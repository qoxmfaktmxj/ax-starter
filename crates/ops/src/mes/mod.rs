//! MES 기준정보, 작업지시 배포와 현장 실행. 규칙은 `docs/manufacturing/MES.md`에 있다.
mod dto;
mod masters;
mod orders;
mod performance;
mod routes;
mod terminal;
mod view;

pub(crate) use routes::router;

use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    command,
    db::{self, Tx, db_error},
    time::{js_iso_string, unix_ms},
    validate::parse_id,
    version, write,
};
use axum::http::StatusCode;
use serde::{Serialize, Serializer, ser::Error as _};
use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::scope::Access;
use dto::{Command, MasterAction, OrderAction, Work};

const DENIED: &str = "이 조직의 MES 업무를 이용할 수 없습니다.";

fn invalid(message: &str) -> ApiProblem {
    ApiProblem::new(StatusCode::BAD_REQUEST, "INVALID_MES_INPUT", message)
}

fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "MES_CONFLICT")
}

/// 응답 시각. 다른 API와 같은 UTC 밀리초 문자열로 나간다.
#[derive(Debug, Clone, Copy, sqlx::Type, ToSchema)]
#[sqlx(transparent)]
#[schema(value_type = String, format = DateTime)]
struct MesTime(OffsetDateTime);

impl Serialize for MesTime {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        js_iso_string(unix_ms(self.0))
            .ok_or_else(|| S::Error::custom("나타낼 수 없는 시각"))?
            .serialize(serializer)
    }
}

#[derive(Debug, Serialize, ToSchema)]
struct MesOrganization {
    id: Uuid,
    name: String,
}

#[derive(Debug, Serialize, ToSchema)]
struct MesMaster {
    id: Uuid,
    code: String,
    name: String,
}

/// 볼 수 있는 조직과 이번 조회의 조직.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MesScope {
    #[schema(required)]
    org_id: Option<Uuid>,
    organizations: Vec<MesOrganization>,
}

/// 조회 트랜잭션을 열고 권한과 조직을 확인한다. 조직을 고르지 않으면 소속 조직, 그다음은 첫 조직이다.
async fn open(
    pool: &PgPool,
    session: &Actor,
    permission: Permission,
    selected: Option<&str>,
) -> Result<(Tx, MesScope), ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let current = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    let access = Access::of(session, &current, permission, DENIED)?;
    let organizations = sqlx::query_as!(
        MesOrganization,
        "SELECT id,name FROM organizations WHERE $1::boolean OR id=$2 ORDER BY name",
        access.all,
        access.org_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let org_id = match selected.map(parse_id).transpose()? {
        Some(id) if organizations.iter().any(|o| o.id == id) => Some(id),
        Some(_) => return Err(ApiProblem::forbidden(DENIED)),
        None => organizations
            .iter()
            .find(|o| Some(o.id) == access.org_id)
            .or(organizations.first())
            .map(|o| o.id),
    };
    Ok((
        tx,
        MesScope {
            org_id,
            organizations,
        },
    ))
}

enum Action {
    Master(MasterAction),
    Order(OrderAction),
    Work(Work),
}

impl From<MasterAction> for Action {
    fn from(action: MasterAction) -> Self {
        Self::Master(action)
    }
}

impl From<OrderAction> for Action {
    fn from(action: OrderAction) -> Self {
        Self::Order(action)
    }
}

impl From<Work> for Action {
    fn from(work: Work) -> Self {
        Self::Work(work)
    }
}

/// 세 명령이 함께 쓰는 재인가, 조직 확인, 요청 ID 멱등성과 감사.
async fn execute<T: Serialize + Into<Action>>(
    pool: &PgPool,
    session: &Actor,
    permission: Permission,
    cmd: Command<T>,
) -> Result<Value, ApiProblem> {
    let input = json!(cmd);
    let name = input["action"].as_str().unwrap_or_default();
    let operation = format!("mes.{name}");
    let operation = operation.as_str();
    let (org_id, request_id) = (cmd.org_id, cmd.request_id);
    let action = cmd.action.into();
    let input = &input;
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        operation,
        &[permission],
        |mut tx, current| async move {
            let org = match target(&mut tx, session, &current, permission, org_id).await {
                Ok(org) => org,
                Err(problem) => return (tx, Err(problem)),
            };
            let actor = &current;
            command::run(
                tx,
                actor,
                operation,
                &request_id,
                input,
                &[name],
                |mut tx| async move {
                    let result = match &action {
                        Action::Master(input) => masters::save(&mut tx, org, input).await,
                        Action::Order(input) => orders::execute(&mut tx, actor, org, input).await,
                        Action::Work(input) => terminal::execute(&mut tx, actor, org, input).await,
                    };
                    (tx, result.map(|id| json!({ "id": id })))
                },
            )
            .await
        },
    )
    .await
}

async fn target(
    tx: &mut Tx,
    session: &Actor,
    current: &Actor,
    permission: Permission,
    org: Uuid,
) -> Result<Uuid, ApiProblem> {
    let access = Access::of(session, current, permission, DENIED)?;
    if access.foreign(&org.to_string()) {
        return Err(ApiProblem::forbidden(DENIED));
    }
    sqlx::query_scalar!("SELECT id FROM organizations WHERE id=$1", org)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(|| ApiProblem::forbidden(DENIED))
}

/// 작업지시 행을 잠그고 마감과 버전을 확인한다. 뒤이은 조회는 앞서 끝난 명령을 반영한 값이다.
async fn lock_order(tx: &mut Tx, org: Uuid, order: Uuid, expected: i64) -> Result<(), ApiProblem> {
    let row = sqlx::query!(
        "SELECT m.row_version,m.closed_at FROM mes_orders m JOIN manufacturing_orders w ON w.id=m.order_id
         WHERE m.order_id=$1 AND w.org_id=$2 FOR UPDATE OF m",
        order,
        org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 조직에서 배포한 작업지시를 선택하세요."))?;
    if row.closed_at.is_some() {
        return Err(conflict("이미 마감한 작업지시입니다."));
    }
    version::check(row.row_version, expected)
}

/// 덧붙일 현장 기록 하나. 쓰지 않는 칸은 비운다.
struct Event<'a> {
    operation_id: Uuid,
    kind: &'a str,
    at: OffsetDateTime,
    equipment_id: Option<Uuid>,
    worker_id: Option<Uuid>,
    good: &'a str,
    scrap: &'a str,
    reason_id: Option<Uuid>,
    item_id: Option<Uuid>,
    lot_id: Option<Uuid>,
    quantity: &'a str,
    voids_id: Option<Uuid>,
    note: &'a str,
}

impl<'a> Event<'a> {
    fn new(operation_id: Uuid, kind: &'a str, at: OffsetDateTime) -> Self {
        Self {
            operation_id,
            kind,
            at,
            equipment_id: None,
            worker_id: None,
            good: "0",
            scrap: "0",
            reason_id: None,
            item_id: None,
            lot_id: None,
            quantity: "0",
            voids_id: None,
            note: "",
        }
    }
}

/// 기록을 덧붙이고 작업지시 버전을 올린다. 기록 순번을 돌려준다.
async fn record(tx: &mut Tx, actor: &Actor, event: &Event<'_>) -> Result<i64, ApiProblem> {
    let sequence = sqlx::query_scalar!(
        "INSERT INTO mes_events(operation_id,kind,at,actor_id,equipment_id,worker_id,good,scrap,reason_id,
           item_id,lot_id,quantity,voids_id,note)
         VALUES ($1,$2,$3,$4,$5,$6,$7::text::numeric,$8::text::numeric,$9,$10,$11,$12::text::numeric,$13,$14)
         RETURNING sequence",
        event.operation_id,
        event.kind,
        event.at,
        actor.actor_id,
        event.equipment_id,
        event.worker_id,
        event.good,
        event.scrap,
        event.reason_id,
        event.item_id,
        event.lot_id,
        event.quantity,
        event.voids_id,
        event.note
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    sqlx::query!(
        "UPDATE mes_orders SET row_version=row_version+1
         WHERE order_id=(SELECT order_id FROM mes_operations WHERE job_card_id=$1)",
        event.operation_id
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(sequence)
}
