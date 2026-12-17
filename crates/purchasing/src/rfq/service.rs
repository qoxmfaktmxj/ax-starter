//! 견적 행 변경, 선정과 발주 전환은 같은 RFQ 행 잠금을 공유한다.
use super::{
    dto::{RfqCommand, RfqCreate},
    read::{self, Header},
};
use crate::{OrderLineInput, OrderSource, approved_source, insert_order, service::not_found};
use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    command,
    db::{Tx, db_error},
    rules::{DocumentKind, document_number},
    time::app_today,
    validate::parse_id,
    version, write,
};
use ax_rules::purchasing_rfq::{
    Quote, RfqLine, RfqQuoteLine, SelectionError, compare_quotes, quote_selection,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

const CREATE: &str = "purchase.rfq.create";

fn invalid(code: &str, message: &str) -> ApiProblem {
    ApiProblem::new(StatusCode::UNPROCESSABLE_ENTITY, code, message)
}

async fn create_rfq(
    tx: &mut Tx,
    actor_id: Uuid,
    source: OrderSource,
    input: &RfqCreate,
) -> Result<Value, ApiProblem> {
    let lines = source
        .lines
        .iter()
        .filter(|row| row.remaining > 0)
        .map(|row| {
            Ok(RfqLine {
                source_line_id: row.line.source_line_id.to_string(),
                quantity: i32::try_from(row.remaining).map_err(|_| ApiProblem::internal())?,
            })
        })
        .collect::<Result<Vec<_>, ApiProblem>>()?;
    if lines.is_empty() {
        return Err(ApiProblem::conflict(
            "발주할 잔량이 없는 요청입니다.",
            "INSUFFICIENT_REMAINING",
        ));
    }
    let ids = input
        .supplier_ids
        .iter()
        .map(|s| parse_id(s))
        .collect::<Result<Vec<_>, _>>()?;
    let active = sqlx::query_scalar!(
        "SELECT id FROM purchase_suppliers WHERE id=ANY($1) AND active FOR SHARE",
        &ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if active.len() != ids.len() {
        return Err(ApiProblem::invalid("활성 공급사를 2곳 이상 선택하세요."));
    }
    let row = sqlx::query!(
        "INSERT INTO purchase_rfqs(approval_id,lines,created_by) VALUES($1,$2,$3) RETURNING id,number",
        source.id,
        json!(lines),
        actor_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    sqlx::query!(
        "INSERT INTO purchase_rfq_suppliers(rfq_id,supplier_id) SELECT $1,unnest($2::uuid[])",
        row.id,
        &ids
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":row.id,"number":document_number(DocumentKind::PurchaseRfq,row.number)}))
}

pub(super) async fn create(
    pool: &PgPool,
    session: &Actor,
    input: RfqCreate,
) -> Result<Value, ApiProblem> {
    let id = parse_id(&input.approval_id)?;
    let payload = input.hash_input();
    let input = &input;
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        CREATE,
        &[Permission::PurchaseOrderCreate],
        |mut tx, actor| async move {
            let source = match approved_source(&mut tx, &actor, id, true).await {
                Ok(s) => s,
                Err(e) => return (tx, Err(e)),
            };
            let actor_id = actor.actor_id;
            command::run(
                tx,
                &actor,
                CREATE,
                &input.request_id,
                &payload,
                &["lines", "suppliers"],
                |mut tx| async move {
                    let result = create_rfq(&mut tx, actor_id, source, input).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

fn quote_total(
    requested: &[RfqLine],
    lines: &[RfqQuoteLine],
    valid_until: &str,
    today: &str,
) -> Result<String, ApiProblem> {
    // 합계는 purchase_rfq_quotes.total의 numeric(16,0) 범위 안에서만 저장할 수 있다.
    compare_quotes(
        requested,
        &[Quote {
            id: "new",
            valid_until,
            lines,
        }],
        today,
    )
    .ok()
    .and_then(|mut result| result.quotes.pop())
    .map(|quote| quote.total)
    .filter(|total| total.len() <= 16)
    .ok_or_else(|| ApiProblem::invalid("요청 품목마다 견적 단가를 한 번씩 입력하세요."))
}

async fn record_quote(
    tx: &mut Tx,
    actor: &Actor,
    rfq: &Header,
    supplier_id: &str,
    valid_until: &str,
    lines: &[RfqQuoteLine],
    today: &str,
) -> Result<(), ApiProblem> {
    let supplier = sqlx::query_scalar!(
        "SELECT i.supplier_id FROM purchase_rfq_suppliers i JOIN purchase_suppliers s ON s.id=i.supplier_id
           WHERE i.rfq_id=$1 AND i.supplier_id=$2 AND s.active",
        rfq.id,
        parse_id(supplier_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::invalid("견적을 요청한 공급사를 선택하세요."))?;
    let total = quote_total(&rfq.lines.0, lines, valid_until, today)?;
    let ordered = rfq
        .lines
        .iter()
        .map(|line| {
            lines
                .iter()
                .find(|l| l.source_line_id == line.source_line_id)
                .ok_or_else(ApiProblem::internal)
        })
        .collect::<Result<Vec<_>, _>>()?;
    sqlx::query!(
        "INSERT INTO purchase_rfq_quotes(rfq_id,supplier_id,valid_until,lines,total,recorded_by,recorded_at)
         VALUES($1,$2,$3::text::date,$4,$5::text::numeric,$6,date_trunc('milliseconds',$7::timestamptz))
         ON CONFLICT(rfq_id,supplier_id) DO UPDATE SET valid_until=excluded.valid_until,lines=excluded.lines,
            total=excluded.total,recorded_by=excluded.recorded_by,recorded_at=excluded.recorded_at",
        rfq.id,
        supplier,
        valid_until,
        json!(ordered),
        total,
        actor.actor_id,
        OffsetDateTime::now_utc()
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(())
}

async fn convert(
    tx: &mut Tx,
    actor: &Actor,
    rfq: &Header,
    today: &str,
) -> Result<Uuid, ApiProblem> {
    let selected = sqlx::query!(
        r#"SELECT supplier_id,valid_until::text AS "valid_until!" FROM purchase_rfq_quotes WHERE id=$1 AND rfq_id=$2"#,
        rfq.selected_quote_id,
        rfq.id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::invalid("발주할 견적을 먼저 선정하세요."))?;
    if selected.valid_until.as_str() < today {
        return Err(invalid(
            "QUOTE_EXPIRED",
            "선정한 견적의 유효기한이 지났습니다. 견적을 다시 받으세요.",
        ));
    }
    let source = approved_source(tx, actor, rfq.approval_id, true).await?;
    let mut lines = rfq
        .lines
        .iter()
        .map(|line| OrderLineInput {
            source_line_id: line.source_line_id.clone(),
            quantity: line.quantity,
        })
        .collect::<Vec<_>>();
    // 공급사 견적의 원행 ID는 생성 시 DB에서 읽은 소문자 UUID다.
    lines.sort_by(|a, b| a.source_line_id.cmp(&b.source_line_id));
    let order = insert_order(tx, actor, &source, selected.supplier_id, &lines).await?;
    Ok(order.id)
}

async fn apply(
    tx: &mut Tx,
    actor: &Actor,
    rfq: Header,
    input: &RfqCommand,
) -> Result<Value, ApiProblem> {
    version::check(rfq.row_version, input.metadata().2)?;
    if rfq.status == "ORDERED" {
        return Err(ApiProblem::conflict(
            "이미 발주로 전환한 견적 요청입니다.",
            "RFQ_ORDERED",
        ));
    }
    let today = app_today();
    let row_version = version::next(rfq.row_version)?;
    let (status, selected, reason, order_id) = match input {
        RfqCommand::Quote {
            supplier_id,
            valid_until,
            lines,
            ..
        } => {
            record_quote(tx, actor, &rfq, supplier_id, valid_until, lines, &today).await?;
            ("OPEN", None, None, None)
        }
        RfqCommand::Select {
            quote_id, reason, ..
        } => {
            let (_, comparison) = read::comparison(tx, &rfq, &today).await?;
            quote_selection(&comparison, quote_id, reason.as_deref()).map_err(|e| match e {
                SelectionError::NotFound => not_found(),
                SelectionError::Expired => invalid(
                    "QUOTE_EXPIRED",
                    "유효기한이 지난 견적은 선정할 수 없습니다.",
                ),
                SelectionError::ReasonRequired => invalid(
                    "SELECTION_REASON_REQUIRED",
                    "최저가가 아닌 견적을 선정하려면 사유를 입력하세요.",
                ),
            })?;
            (
                "SELECTED",
                Some(parse_id(quote_id)?),
                reason.as_deref().filter(|s| !s.is_empty()),
                None,
            )
        }
        RfqCommand::Order { .. } => {
            let id = convert(tx, actor, &rfq, &today).await?;
            (
                "ORDERED",
                rfq.selected_quote_id,
                rfq.selection_reason.as_deref(),
                Some(id),
            )
        }
    };
    sqlx::query!(
        "UPDATE purchase_rfqs SET row_version=$2,status=$3,selected_quote_id=$4,selection_reason=$5,order_id=$6 WHERE id=$1",
        rfq.id,
        row_version,
        status,
        selected,
        reason,
        order_id
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":rfq.id,"rowVersion":row_version,"orderId":order_id}))
}

pub(super) async fn change(
    pool: &PgPool,
    session: &Actor,
    id: &str,
    input: RfqCommand,
) -> Result<Value, ApiProblem> {
    let (op, key, _, fields) = input.metadata();
    let payload = input.hash_input(id);
    let rfq_id = parse_id(id)?;
    let input = &input;
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        op,
        &[Permission::PurchaseOrderCreate],
        |mut tx, actor| async move {
            let row = match read::scoped(&mut tx, &actor, rfq_id, true).await {
                Ok(row) => row,
                Err(e) => return (tx, Err(e)),
            };
            let actor = &actor;
            command::run(tx, actor, op, key, &payload, fields, |mut tx| async move {
                let result = apply(&mut tx, actor, row, input).await;
                (tx, result)
            })
            .await
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn rejects_total_exceeding_sixteen_digits_before_storage() {
        let line = |id: &str, quantity| RfqLine {
            source_line_id: id.into(),
            quantity,
        };
        let quote = |id: &str, price: &str| RfqQuoteLine {
            source_line_id: id.into(),
            unit_price: price.into(),
            lead_time_days: 1,
        };
        let quote_a = quote("a", "999999999999");
        let date = "2026-12-31";
        let requested = [line("a", 10_000), line("b", 1)];
        let prices = [quote_a.clone(), quote("b", "9999")];
        assert_eq!(
            quote_total(&requested, &prices, date, date).unwrap(),
            "9999999999999999"
        );
        let overflow = [quote_a.clone(), quote("b", "10000")];
        for error in [
            quote_total(&requested, &overflow, date, date).unwrap_err(),
            quote_total(&[line("a", 10_001)], &[quote_a], date, date).unwrap_err(),
        ] {
            assert_eq!(error.status, 422);
            assert_eq!(error.code, "VALIDATION");
            assert_eq!(
                error.message,
                "요청 품목마다 견적 단가를 한 번씩 입력하세요."
            );
        }
    }
}
