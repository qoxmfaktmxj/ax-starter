//! `packages/server/sales/returns.ts`. 원납품 출고와 청구, 이전 반품을 다시 읽어 품목별 반품 가능 수량을 계산한다.
//! 품목 ID는 TS처럼 문자열로 비교한다(납품 문서의 품목 ID는 견적 입력 원문을 그대로 저장한다).
use crate::{dto::SalesReturnCommand, service::iso};
use ax_finance::{inventory::lock_inventory, valuation::valuation_settings};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    money::Money,
    rules::{DocumentKind, document_number},
    validate::parse_id,
};
use ax_ops::manufacturing::{
    LotAllocation, ReturnStockLine, post_sales_return_stock,
    quantity::{decimal, scaled},
};
use ax_rules::sales::SalesLine;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::types::Json;
use std::collections::HashMap;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

/// 판매 문서 한 행. 원천 문서 조회와 반품의 원납품에 쓴다.
pub(crate) struct Delivery {
    pub id: Uuid,
    pub org_id: Uuid,
    pub kind: String,
    pub number: i64,
    pub customer_id: Uuid,
    pub customer_name: String,
    pub title: String,
    pub lines: Json<Vec<SalesLine>>,
    pub total: String,
    pub warehouse_id: Option<Uuid>,
}

impl Delivery {
    pub(crate) async fn find(
        tx: &mut Tx,
        org: Uuid,
        id: Uuid,
        kind: &str,
        for_update: bool,
    ) -> Result<Option<Self>, ApiProblem> {
        let row = if for_update {
            sqlx::query_as!(
                Delivery,
                r#"SELECT id,org_id,kind,number,customer_id,customer_name,title,
                     lines AS "lines: Json<Vec<SalesLine>>",total::text AS "total!",warehouse_id
                   FROM sales_documents WHERE org_id=$1 AND id=$2 AND kind=$3 FOR UPDATE"#,
                org,
                id,
                kind
            )
            .fetch_optional(&mut **tx)
            .await
        } else {
            sqlx::query_as!(
                Delivery,
                r#"SELECT id,org_id,kind,number,customer_id,customer_name,title,
                     lines AS "lines: Json<Vec<SalesLine>>",total::text AS "total!",warehouse_id
                   FROM sales_documents WHERE org_id=$1 AND id=$2 AND kind=$3"#,
                org,
                id,
                kind
            )
            .fetch_optional(&mut **tx)
            .await
        };
        row.map_err(|e| db_error(&e))
    }
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReturnInvoice {
    id: Uuid,
    number: String,
    returnable: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReturnLotOption {
    lot_id: Uuid,
    code: String,
    quantity: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReturnBalance {
    #[schema(format = Uuid)]
    item_id: String,
    code: String,
    name: String,
    unit: String,
    delivered: String,
    returned: String,
    returnable: String,
    unbilled: String,
    invoices: Vec<ReturnInvoice>,
    lots: Vec<ReturnLotOption>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReturnHistoryLine {
    id: Uuid,
    item_id: Uuid,
    #[schema(required = true)]
    invoice_id: Option<Uuid>,
    quantity: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReturnHistory {
    id: Uuid,
    number: String,
    warehouse_id: Uuid,
    reason: String,
    #[schema(format = DateTime)]
    created_at: String,
    lines: Vec<ReturnHistoryLine>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SalesReturnWorkspace {
    lines: Vec<ReturnBalance>,
    returns: Vec<ReturnHistory>,
}

struct Original {
    id: Uuid,
    item_id: Uuid,
    quantity: String,
    amount: Option<String>,
}

struct Invoice {
    id: Uuid,
    number: i64,
    lines: Json<Vec<SalesLine>>,
}

struct Prior {
    header_id: Uuid,
    number: i64,
    warehouse_id: Uuid,
    reason: String,
    created_at: OffsetDateTime,
    line_id: Uuid,
    item_id: Uuid,
    invoice_id: Option<Uuid>,
    quantity: String,
}

struct LotRow {
    item_id: Uuid,
    lot_id: Uuid,
    code: String,
    quantity: String,
}

struct Facts {
    originals: Vec<Original>,
    invoices: Vec<Invoice>,
    prior: Vec<Prior>,
    shipped: Vec<LotRow>,
    returned: Vec<LotRow>,
    tracked: Vec<Uuid>,
}

async fn source_facts(tx: &mut Tx, delivery: &Delivery) -> Result<Facts, ApiProblem> {
    let org = delivery.org_id;
    let originals = sqlx::query_as!(
        Original,
        r#"SELECT m.id,m.item_id,m.quantity::text AS "quantity!",v.amount::text AS "amount?"
           FROM stock_movements m JOIN stock_entries e ON e.id=m.entry_id
           LEFT JOIN inventory_valuation_movements v ON v.movement_id=m.id
           WHERE e.org_id=$1 AND e.sales_delivery_id=$2 AND e.kind='SALES_ISSUE'"#,
        org,
        delivery.id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let invoices = sqlx::query_as!(
        Invoice,
        r#"SELECT id,number,lines AS "lines: Json<Vec<SalesLine>>" FROM sales_documents
           WHERE org_id=$1 AND source_id=$2 AND kind='invoice' ORDER BY number"#,
        org,
        delivery.id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let prior = sqlx::query_as!(
        Prior,
        r#"SELECT r.id AS header_id,r.number,r.warehouse_id,r.reason,r.created_at,
             l.id AS line_id,l.item_id,l.invoice_id,l.quantity::text AS "quantity!"
           FROM sales_returns r JOIN sales_return_lines l ON l.return_id=r.id
           WHERE r.org_id=$1 AND r.delivery_id=$2 ORDER BY r.number DESC,l.id"#,
        org,
        delivery.id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let movement_ids: Vec<Uuid> = originals.iter().map(|o| o.id).collect();
    let shipped = sqlx::query_as!(
        LotRow,
        r#"SELECT m.item_id,lm.lot_id,l.code,lm.quantity::text AS "quantity!"
           FROM inventory_lot_movements lm JOIN stock_movements m ON m.id=lm.movement_id
           JOIN inventory_lots l ON l.id=lm.lot_id WHERE lm.movement_id=ANY($1)"#,
        &movement_ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let returned = sqlx::query_as!(
        LotRow,
        r#"SELECT m.item_id,lm.lot_id,''::text AS "code!",lm.quantity::text AS "quantity!"
           FROM inventory_lot_movements lm JOIN stock_movements m ON m.id=lm.movement_id
           JOIN sales_returns r ON r.stock_entry_id=m.entry_id
           WHERE r.org_id=$1 AND r.delivery_id=$2"#,
        org,
        delivery.id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let item_ids = delivery
        .lines
        .iter()
        .map(|l| parse_id(&l.item_id))
        .collect::<Result<Vec<_>, _>>()?;
    let tracked = sqlx::query_scalar!(
        "SELECT item_id FROM inventory_lot_tracking WHERE org_id=$1 AND item_id=ANY($2)",
        org,
        &item_ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(Facts {
        originals,
        invoices,
        prior,
        shipped,
        returned,
        tracked,
    })
}

fn qty(text: &str) -> Result<i128, ApiProblem> {
    scaled(text).map_err(|_| ApiProblem::internal())
}

fn sum<'a>(values: impl IntoIterator<Item = &'a str>) -> Result<i128, ApiProblem> {
    let mut total = 0_i128;
    for v in values {
        total = total
            .checked_add(qty(v)?)
            .ok_or_else(ApiProblem::internal)?;
    }
    Ok(total)
}

fn available(total: i128, used: i128) -> String {
    decimal((total - used).max(0))
}

fn same(id: Uuid, raw: &str) -> bool {
    id.to_string() == raw
}

/// returns.ts:157-217 `lineBalance`.
fn line_balance(row: &SalesLine, facts: &Facts) -> Result<ReturnBalance, ApiProblem> {
    let prior: Vec<&Prior> = facts
        .prior
        .iter()
        .filter(|p| same(p.item_id, &row.item_id))
        .collect();
    let returned = sum(prior.iter().map(|p| p.quantity.as_str()))?;
    let billed: Vec<(&Invoice, &SalesLine)> = facts
        .invoices
        .iter()
        .flat_map(|invoice| {
            invoice
                .lines
                .iter()
                .filter(|l| l.item_id == row.item_id)
                .map(move |l| (invoice, l))
        })
        .collect();
    let delivered = qty(&row.quantity)?;
    let unbilled_used = sum(billed.iter().map(|(_, l)| l.quantity.as_str()).chain(
        prior
            .iter()
            .filter(|p| p.invoice_id.is_none())
            .map(|p| p.quantity.as_str()),
    ))?;
    let mut invoices = Vec::with_capacity(billed.len());
    for (invoice, line) in &billed {
        let used = sum(prior
            .iter()
            .filter(|p| p.invoice_id == Some(invoice.id))
            .map(|p| p.quantity.as_str()))?;
        invoices.push(ReturnInvoice {
            id: invoice.id,
            number: document_number(DocumentKind::SalesInvoice, invoice.number),
            returnable: available(qty(&line.quantity)?, used),
        });
    }
    let mut lots = Vec::new();
    for lot in facts
        .shipped
        .iter()
        .filter(|l| same(l.item_id, &row.item_id))
    {
        let used = sum(facts
            .returned
            .iter()
            .filter(|r| same(r.item_id, &row.item_id) && r.lot_id == lot.lot_id)
            .map(|r| r.quantity.as_str()))?;
        let quantity = available(qty(&lot.quantity)?.abs(), used);
        if quantity != "0" {
            lots.push(ReturnLotOption {
                lot_id: lot.lot_id,
                code: lot.code.clone(),
                quantity,
            });
        }
    }
    Ok(ReturnBalance {
        item_id: row.item_id.clone(),
        code: row.code.clone(),
        name: row.name.clone(),
        unit: row.unit.clone(),
        delivered: row.quantity.clone(),
        returned: decimal(returned),
        returnable: available(delivered, returned),
        unbilled: available(delivered, unbilled_used),
        invoices,
        lots,
    })
}

pub(crate) async fn workspace(
    tx: &mut Tx,
    delivery: &Delivery,
) -> Result<SalesReturnWorkspace, ApiProblem> {
    let facts = source_facts(tx, delivery).await?;
    let mut returns: Vec<ReturnHistory> = Vec::new();
    for p in &facts.prior {
        let line = ReturnHistoryLine {
            id: p.line_id,
            item_id: p.item_id,
            invoice_id: p.invoice_id,
            quantity: decimal(qty(&p.quantity)?),
        };
        match returns.iter_mut().find(|h| h.id == p.header_id) {
            Some(history) => history.lines.push(line),
            None => returns.push(ReturnHistory {
                id: p.header_id,
                number: document_number(DocumentKind::SalesReturn, p.number),
                warehouse_id: p.warehouse_id,
                reason: p.reason.clone(),
                created_at: iso(p.created_at),
                lines: vec![line],
            }),
        }
    }
    let lines = delivery
        .lines
        .iter()
        .map(|row| line_balance(row, &facts))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(SalesReturnWorkspace { lines, returns })
}

fn return_conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "SALES_RETURN_CONFLICT")
}

/// 원가 누계를 반올림(ROUND_HALF_UP)한 뒤 차이를 이번 반품 원가로 쓴다.
fn cumulative(source_cost: i128, n: i128, delivered: i128) -> Result<i128, ApiProblem> {
    let numerator = source_cost
        .checked_mul(n)
        .ok_or_else(ApiProblem::internal)?;
    if delivered <= 0 {
        return Err(ApiProblem::internal());
    }
    Ok((2 * numerator + delivered).div_euclid(2 * delivered))
}

struct Prepared {
    item_id: Uuid,
    quantity: String,
    invoice_id: Option<Uuid>,
    original_movement_id: Uuid,
    cost: Option<i128>,
}

/// returns.ts:236-359 `postSalesReturn`.
pub(crate) async fn post(
    tx: &mut Tx,
    actor: &Actor,
    delivery: &Delivery,
    input: &SalesReturnCommand,
) -> Result<Value, ApiProblem> {
    let org = delivery.org_id;
    lock_inventory(tx, org).await?;
    let facts = source_facts(tx, delivery).await?;
    let valued = valuation_settings(tx, org).await?.is_some();
    let mut balances = HashMap::new();
    for row in &delivery.lines.0 {
        balances.insert(row.item_id.as_str(), line_balance(row, &facts)?);
    }
    let mut quantities: HashMap<&str, i128> = HashMap::new();
    let mut prepared = Vec::with_capacity(input.lines.len());
    for line in &input.lines {
        let balance = balances.get(line.item_id.as_str());
        let original = facts
            .originals
            .iter()
            .find(|o| same(o.item_id, &line.item_id));
        let (Some(balance), Some(original)) = (balance, original) else {
            return Err(return_conflict(
                "원납품 품목의 출고 수량을 확인할 수 없습니다.",
            ));
        };
        let delivered = qty(&balance.delivered)?;
        if qty(&original.quantity)? != -delivered {
            return Err(return_conflict(
                "원납품 품목의 출고 수량을 확인할 수 없습니다.",
            ));
        }
        let eligible = match &line.invoice_id {
            None => Some(balance.unbilled.as_str()),
            Some(id) => balance
                .invoices
                .iter()
                .find(|i| same(i.id, id))
                .map(|i| i.returnable.as_str()),
        };
        let requested = qty(&line.quantity)?;
        if eligible
            .map(qty)
            .transpose()?
            .is_none_or(|eligible| requested > eligible)
        {
            return Err(return_conflict(
                "원납품의 미청구 또는 선택한 원청구 반품 가능 수량을 초과했습니다.",
            ));
        }
        let already = quantities.get(line.item_id.as_str()).copied().unwrap_or(0);
        let total = already + requested;
        if total > qty(&balance.returnable)? {
            return Err(return_conflict("원납품의 남은 반품 수량을 초과했습니다."));
        }
        if valued && original.amount.is_none() {
            return Err(return_conflict("원출고 평가원가를 확인할 수 없습니다."));
        }
        if facts.tracked.iter().any(|id| same(*id, &line.item_id))
            && !facts.shipped.iter().any(|l| same(l.item_id, &line.item_id))
        {
            return Err(return_conflict(
                "로트 추적 개시 이전 출고의 원본 로트를 확인할 수 없습니다.",
            ));
        }
        let cost = match &original.amount {
            Some(amount) => {
                let before = qty(&balance.returned)? + already;
                let source: i128 = amount
                    .parse::<i128>()
                    .map_err(|_| ApiProblem::internal())?
                    .abs();
                Some(
                    cumulative(source, before + requested, delivered)?
                        - cumulative(source, before, delivered)?,
                )
            }
            None => None,
        };
        quantities.insert(line.item_id.as_str(), total);
        prepared.push(Prepared {
            item_id: parse_id(&line.item_id)?,
            quantity: line.quantity.clone(),
            invoice_id: line.invoice_id.as_deref().map(parse_id).transpose()?,
            original_movement_id: original.id,
            cost,
        });
    }
    let lots = input.lot_allocations.as_deref().unwrap_or_default();
    for lot in lots {
        let option = balances
            .get(lot.item_id.as_str())
            .and_then(|b| b.lots.iter().find(|l| same(l.lot_id, &lot.lot_id)));
        if lot.warehouse_id != input.warehouse_id || !quantities.contains_key(lot.item_id.as_str())
        {
            return Err(ApiProblem::invalid(
                "반품 품목과 창고에 맞춰 원납품 로트를 배부하세요.",
            ));
        }
        let exceeded = match option {
            Some(option) => qty(&lot.quantity)? > qty(&option.quantity)?,
            None => true,
        };
        if exceeded {
            return Err(return_conflict(
                "원납품 로트의 남은 반품 수량을 초과했습니다.",
            ));
        }
    }
    let stock_lines = prepared
        .iter()
        .map(|p| {
            Ok(ReturnStockLine {
                item_id: p.item_id,
                quantity: p.quantity.clone(),
                cost: p
                    .cost
                    .map(|c| Money::try_from_i128_with_scale(c, 0))
                    .transpose()
                    .map_err(|_| ApiProblem::internal())?,
            })
        })
        .collect::<Result<Vec<_>, ApiProblem>>()?;
    let allocations: Option<Vec<LotAllocation>> = input.lot_allocations.as_ref().map(|rows| {
        rows.iter()
            .map(|l| LotAllocation {
                item_id: l.item_id.clone(),
                warehouse_id: l.warehouse_id.clone(),
                direction: "IN".into(),
                quantity: l.quantity.clone(),
                lot_id: Some(l.lot_id.clone()),
                new_lot: None,
            })
            .collect()
    });
    let entry = post_sales_return_stock(
        tx,
        actor,
        org,
        parse_id(&input.warehouse_id)?,
        &stock_lines,
        allocations.as_deref(),
    )
    .await?;
    let header = sqlx::query!(
        "INSERT INTO sales_returns(org_id,delivery_id,warehouse_id,reason,stock_entry_id,created_by,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id,number",
        org,
        delivery.id,
        parse_id(&input.warehouse_id)?,
        input.reason,
        entry.id,
        actor.actor_id,
        entry.created_at
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    for p in &prepared {
        sqlx::query!(
            "INSERT INTO sales_return_lines(return_id,item_id,original_movement_id,invoice_id,quantity,cost)
             VALUES ($1,$2,$3,$4,$5::text::numeric,$6::text::numeric)",
            header.id,
            p.item_id,
            p.original_movement_id,
            p.invoice_id,
            p.quantity,
            p.cost.map(|c| c.to_string())
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    }
    Ok(json!({
        "id": header.id,
        "number": document_number(DocumentKind::SalesReturn, header.number),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cumulative_cost_rounds_half_up() {
        let m = 1_000_000;
        // 100원을 3개 중 1개씩 반품: 33, 34(67-33), 33(100-67).
        let c = |n: i128| cumulative(100, n * m, 3 * m).unwrap_or(-1);
        assert_eq!(c(1), 33);
        assert_eq!(c(2), 67);
        assert_eq!(c(3), 100);
        assert_eq!(cumulative(5, m, 2 * m).unwrap_or(-1), 3);
    }

    #[test]
    fn available_never_negative_and_strips_scale() {
        assert_eq!(available(3_000_000, 5_000_000), "0");
        assert_eq!(available(10_000_000, 3_000_000), "7");
    }
}
