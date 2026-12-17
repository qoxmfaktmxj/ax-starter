//! 발주 확정과 분할 입고. 요청 헤더 잠금 후의 누적 입고량으로 잔량을 검증한다.
use crate::{dto::FulfillmentCommand, orders::approved_source, service::not_found};
use ax_approval::ports::OrderView;
use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    command,
    db::{Tx, db_error},
    validate::parse_id,
    version, write,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

async fn apply(
    tx: &mut Tx,
    actor_id: Uuid,
    order: &OrderView,
    input: &FulfillmentCommand,
) -> Result<Value, ApiProblem> {
    match input {
        FulfillmentCommand::Confirm { .. } => {
            if order.confirmed_at.is_some() {
                return Err(version::conflict());
            }
            sqlx::query!(
                "UPDATE purchase_orders SET confirmed_at=date_trunc('milliseconds',$2::timestamptz) WHERE id=$1",
                order.id,
                OffsetDateTime::now_utc()
            )
            .execute(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            Ok(json!({"id":order.id}))
        }
        FulfillmentCommand::Receive {
            source_line_id,
            quantity,
            location,
            ..
        } => {
            let line = order
                .lines
                .iter()
                .find(|row| row.source_line_id.to_string() == *source_line_id)
                .ok_or_else(not_found)?;
            if order.confirmed_at.is_none() {
                return Err(ApiProblem::invalid("발주를 먼저 확정하세요."));
            }
            if *quantity > line.quantity - line.received {
                return Err(ApiProblem::conflict(
                    "미입고 수량이 변경되었습니다. 잔량을 확인하세요.",
                    "RECEIPT_EXCEEDS_ORDER",
                ));
            }
            let id = sqlx::query_scalar!(
                "INSERT INTO purchase_receipts(order_id,source_line_id,quantity,location,received_by)
                 VALUES($1,$2,$3,$4,$5) RETURNING id",
                order.id,
                line.source_line_id,
                *quantity,
                location,
                actor_id
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            Ok(json!({"id":id}))
        }
    }
}

pub(crate) async fn fulfill(
    pool: &PgPool,
    session: &Actor,
    id: &str,
    input: FulfillmentCommand,
) -> Result<Value, ApiProblem> {
    let approval_id = parse_id(id)?;
    let payload = input.hash_input(id);
    let (action, order_id, key, fields) = input.metadata();
    let input = &input;
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        action,
        &[Permission::PurchaseOrderCreate],
        |mut tx, actor| async move {
            let source = match approved_source(&mut tx, &actor, approval_id, true).await {
                Ok(source) => source,
                Err(e) => return (tx, Err(e)),
            };
            let Some(order) = source
                .orders
                .into_iter()
                .find(|o| o.id.to_string() == order_id)
            else {
                return (tx, Err(not_found()));
            };
            let actor_id = actor.actor_id;
            command::run(
                tx,
                &actor,
                action,
                key,
                &payload,
                fields,
                |mut tx| async move {
                    let result = apply(&mut tx, actor_id, &order, input).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}
