//! 실행이 읽는 기준정보: 공정, 근무조, 사유, 설비 연결, 로트 채번과 라우팅별 작업표준.
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    db::{Tx, db_error},
    version,
};
use serde::Serialize;
use serde_json::json;
use sqlx::{PgPool, types::Json};
use std::collections::{BTreeSet, HashSet};
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    MesMaster, MesScope, conflict,
    dto::{Equipment, LotRule, MasterAction, Process, Reason, Shift, Standard, Step},
    invalid, open,
};
use crate::manufacturing::{Material, Operation, require_item};

pub(super) async fn save(tx: &mut Tx, org: Uuid, input: &MasterAction) -> Result<Uuid, ApiProblem> {
    match input {
        MasterAction::Process(row) => process(tx, org, row).await,
        MasterAction::Shift(row) => shift(tx, org, row).await,
        MasterAction::Reason(row) => reason(tx, org, row).await,
        MasterAction::Equipment(row) => equipment(tx, org, row).await,
        MasterAction::LotRule(row) => lot_rule(tx, org, row).await,
        MasterAction::Standard(row) => standard(tx, org, row).await,
    }
}

struct Saved {
    id: Uuid,
    row_version: i32,
}

/// 저장문은 모두 `INSERT ... ON CONFLICT(기본키) DO UPDATE ... WHERE row_version`이다. 버전이 다르면 행이 없고,
/// 고치려던 행이 없으면 버전 1로 새로 들어간다. 둘 다 버전 충돌로 되돌린다.
fn saved(
    result: Result<Option<Saved>, sqlx::Error>,
    editing: bool,
    duplicate: &str,
) -> Result<Uuid, ApiProblem> {
    match result {
        Ok(Some(row)) if !editing || row.row_version > 1 => Ok(row.id),
        Ok(_) => Err(version::conflict()),
        Err(sqlx::Error::Database(error)) if error.is_unique_violation() => {
            Err(conflict(duplicate))
        }
        Err(error) => Err(db_error(&error)),
    }
}

async fn process(tx: &mut Tx, org: Uuid, row: &Process) -> Result<Uuid, ApiProblem> {
    let edit = row.head.edit.as_ref();
    saved(
        sqlx::query_as!(
            Saved,
            "INSERT INTO mes_processes AS p(id,org_id,code,name,active,setup_minutes,cycle_seconds,instruction)
             VALUES (coalesce($1,gen_random_uuid()),$2,$3,$4,$5,$6,$7::text::numeric,$8)
             ON CONFLICT (id) DO UPDATE SET code=excluded.code,name=excluded.name,active=excluded.active,
               setup_minutes=excluded.setup_minutes,cycle_seconds=excluded.cycle_seconds,
               instruction=excluded.instruction,row_version=p.row_version+1
             WHERE p.org_id=excluded.org_id AND p.row_version=$9::bigint RETURNING id,row_version",
            edit.map(|e| e.id),
            org,
            row.head.code,
            row.head.name,
            row.head.active,
            row.times.setup_minutes,
            row.times.cycle_seconds,
            row.times.instruction,
            edit.map(|e| e.row_version)
        )
        .fetch_optional(&mut **tx)
        .await,
        edit.is_some(),
        "이미 등록된 공정 코드입니다.",
    )
}

/// 시작 시각부터 센 분. 끝나는 시각이 시작과 같으면 하루 뒤다.
fn minutes_after(start: &str, clock: &str, end: bool) -> i32 {
    let minute = |text: &str| -> i32 {
        let (hour, minute) = text.split_once(':').unwrap_or(("0", "0"));
        hour.parse::<i32>().unwrap_or(0) * 60 + minute.parse::<i32>().unwrap_or(0)
    };
    match (minute(clock) - minute(start)).rem_euclid(1440) {
        0 if end => 1440,
        minutes => minutes,
    }
}

async fn shift(tx: &mut Tx, org: Uuid, row: &Shift) -> Result<Uuid, ApiProblem> {
    let inside = match (&row.break_starts_at, &row.break_ends_at) {
        (None, None) => true,
        (Some(from), Some(to)) => {
            let (from, to) = (
                minutes_after(&row.starts_at, from, false),
                minutes_after(&row.starts_at, to, true),
            );
            from < to && to <= minutes_after(&row.starts_at, &row.ends_at, true)
        }
        _ => false,
    };
    if !inside {
        return Err(invalid(
            "휴식은 시작과 종료를 함께 적고 근무 시간 안에 두세요.",
        ));
    }
    let edit = row.head.edit.as_ref();
    saved(
        sqlx::query_as!(
            Saved,
            "INSERT INTO mes_shifts AS s(id,org_id,code,name,active,starts_at,ends_at,break_starts_at,break_ends_at,weekdays)
             VALUES (coalesce($1,gen_random_uuid()),$2,$3,$4,$5,$6::text::time,$7::text::time,$8::text::time,$9::text::time,$10)
             ON CONFLICT (id) DO UPDATE SET code=excluded.code,name=excluded.name,active=excluded.active,
               starts_at=excluded.starts_at,ends_at=excluded.ends_at,break_starts_at=excluded.break_starts_at,
               break_ends_at=excluded.break_ends_at,weekdays=excluded.weekdays,row_version=s.row_version+1
             WHERE s.org_id=excluded.org_id AND s.row_version=$11::bigint RETURNING id,row_version",
            edit.map(|e| e.id),
            org,
            row.head.code,
            row.head.name,
            row.head.active,
            row.starts_at,
            row.ends_at,
            row.break_starts_at,
            row.break_ends_at,
            &row.weekdays,
            edit.map(|e| e.row_version)
        )
        .fetch_optional(&mut **tx)
        .await,
        edit.is_some(),
        "이미 등록된 근무조 코드입니다.",
    )
}

async fn reason(tx: &mut Tx, org: Uuid, row: &Reason) -> Result<Uuid, ApiProblem> {
    if (row.kind == "STOP") != row.loss.is_some() {
        return Err(invalid(
            "정지 사유에는 손실 구분을 고르고 불량 사유에는 비우세요.",
        ));
    }
    let edit = row.head.edit.as_ref();
    saved(
        // 이미 쓴 사유의 불량/정지 구분은 바꾸지 않는다.
        sqlx::query_as!(
            Saved,
            "INSERT INTO mes_reasons AS r(id,org_id,code,name,active,kind,loss)
             VALUES (coalesce($1,gen_random_uuid()),$2,$3,$4,$5,$6,$7)
             ON CONFLICT (id) DO UPDATE SET code=excluded.code,name=excluded.name,active=excluded.active,
               loss=excluded.loss,row_version=r.row_version+1
             WHERE r.org_id=excluded.org_id AND r.kind=excluded.kind AND r.row_version=$8::bigint
             RETURNING id,row_version",
            edit.map(|e| e.id),
            org,
            row.head.code,
            row.head.name,
            row.head.active,
            row.kind,
            row.loss,
            edit.map(|e| e.row_version)
        )
        .fetch_optional(&mut **tx)
        .await,
        edit.is_some(),
        "이미 등록된 사유 코드입니다.",
    )
}

async fn equipment(tx: &mut Tx, org: Uuid, row: &Equipment) -> Result<Uuid, ApiProblem> {
    let id = row.equipment_id;
    let known = sqlx::query_scalar!(
        r#"SELECT EXISTS(SELECT 1 FROM maintenance_equipment WHERE id=$1 AND org_id=$2)
             AND ($3::uuid IS NULL OR EXISTS(SELECT 1 FROM manufacturing_work_centers WHERE id=$3 AND org_id=$2)) AS "known!""#,
        id,
        org,
        row.work_center_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if !known {
        return Err(invalid("이 조직에 등록된 설비와 작업장을 선택하세요."));
    }
    // 단말의 시작과 같은 행을 잠가, 가동 중인 설비가 작업장을 옮기지 않게 한다.
    sqlx::query!(
        "SELECT equipment_id FROM mes_equipment WHERE equipment_id=$1 FOR UPDATE",
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if running(tx, id).await? {
        return Err(conflict(
            "가동 중인 설비입니다. 작업을 정지하거나 완료한 뒤 바꾸세요.",
        ));
    }
    if let Some(center) = row.work_center_id {
        sqlx::query!(
            "INSERT INTO mes_equipment(equipment_id,work_center_id) VALUES ($1,$2)
             ON CONFLICT (equipment_id) DO UPDATE SET work_center_id=excluded.work_center_id",
            id,
            center
        )
        .execute(&mut **tx)
        .await
    } else {
        sqlx::query!("DELETE FROM mes_equipment WHERE equipment_id=$1", id)
            .execute(&mut **tx)
            .await
    }
    .map_err(|e| db_error(&e))?;
    Ok(id)
}

/// 이 설비에서 지금 가동 중인 작업이 있는지. 부르기 전에 `mes_equipment` 행을 잠근다.
pub(super) async fn running(tx: &mut Tx, equipment: Uuid) -> Result<bool, ApiProblem> {
    sqlx::query_scalar!(
        r#"SELECT EXISTS(SELECT 1 FROM mes_operations WHERE equipment_id=$1 AND state='RUNNING') AS "busy!""#,
        equipment
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

async fn lot_rule(tx: &mut Tx, org: Uuid, row: &LotRule) -> Result<Uuid, ApiProblem> {
    require_item(tx, org, row.item_id).await?;
    saved(
        sqlx::query_as!(
            Saved,
            "INSERT INTO mes_lot_rules AS r(item_id,prefix,period,digits,shelf_life_days)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (item_id) DO UPDATE SET prefix=excluded.prefix,period=excluded.period,
               digits=excluded.digits,shelf_life_days=excluded.shelf_life_days,row_version=r.row_version+1
             WHERE r.row_version=$6::bigint RETURNING item_id AS id,row_version",
            row.item_id,
            row.prefix,
            row.period,
            row.digits,
            row.shelf_life_days,
            row.row_version
        )
        .fetch_optional(&mut **tx)
        .await,
        row.row_version.is_some(),
        "",
    )
}

/// 라우팅과 BOM은 등록한 뒤 바뀌지 않는다. 그래서 공정 수와 자재 배정은 저장할 때만 확인한다.
async fn standard(tx: &mut Tx, org: Uuid, row: &Standard) -> Result<Uuid, ApiProblem> {
    let routing = sqlx::query!(
        r#"SELECT r.operations AS "operations: Json<Vec<Operation>>",b.materials AS "materials: Json<Vec<Material>>"
           FROM manufacturing_routings r JOIN manufacturing_boms b ON b.id=r.bom_id WHERE r.id=$1 AND r.org_id=$2"#,
        row.routing_id,
        org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 조직에 등록된 공정 라우팅을 선택하세요."))?;
    if routing.operations.0.len() != row.steps.len() {
        return Err(invalid("라우팅의 공정마다 작업표준을 하나씩 입력하세요."));
    }
    let assigned: Vec<Uuid> = row
        .steps
        .iter()
        .flat_map(|step| step.material_ids.iter().copied())
        .collect();
    let materials = routing
        .materials
        .0
        .iter()
        .map(|m| Uuid::parse_str(&m.item_id))
        .collect::<Result<BTreeSet<_>, _>>()
        .map_err(|_| ApiProblem::internal())?;
    if assigned.len() != materials.len()
        || assigned.iter().copied().collect::<BTreeSet<_>>() != materials
    {
        return Err(invalid("BOM 자재마다 투입할 공정을 하나씩 정하세요."));
    }
    let processes: Vec<Uuid> = row
        .steps
        .iter()
        .map(|step| step.process_id)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let found = sqlx::query_scalar!(
        r#"SELECT count(*) AS "n!" FROM mes_processes WHERE org_id=$1 AND id=ANY($2::uuid[])"#,
        org,
        &processes
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if usize::try_from(found) != Ok(processes.len()) {
        return Err(invalid("이 조직에 등록된 공정을 선택하세요."));
    }
    saved(
        sqlx::query_as!(
            Saved,
            "INSERT INTO mes_work_standards AS s(routing_id,steps) VALUES ($1,$2)
             ON CONFLICT (routing_id) DO UPDATE SET steps=excluded.steps,row_version=s.row_version+1
             WHERE s.row_version=$3::bigint RETURNING routing_id AS id,row_version",
            row.routing_id,
            json!(row.steps),
            row.row_version
        )
        .fetch_optional(&mut **tx)
        .await,
        row.row_version.is_some(),
        "",
    )
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MesProcess {
    id: Uuid,
    code: String,
    name: String,
    active: bool,
    row_version: i32,
    setup_minutes: i32,
    cycle_seconds: String,
    instruction: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MesShift {
    id: Uuid,
    code: String,
    name: String,
    active: bool,
    row_version: i32,
    starts_at: String,
    ends_at: String,
    #[schema(required)]
    break_starts_at: Option<String>,
    #[schema(required)]
    break_ends_at: Option<String>,
    weekdays: Vec<i32>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MesReason {
    id: Uuid,
    code: String,
    name: String,
    active: bool,
    row_version: i32,
    #[schema(pattern = "^(DEFECT|STOP)$")]
    kind: String,
    #[schema(required, pattern = "^(PLANNED|BREAKDOWN|SETUP|WAIT)$")]
    loss: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MesEquipment {
    id: Uuid,
    code: String,
    name: String,
    #[schema(required)]
    work_center_id: Option<Uuid>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MesLotRule {
    prefix: String,
    #[schema(pattern = "^(DAY|MONTH|YEAR)$")]
    period: String,
    digits: i32,
    #[schema(required)]
    shelf_life_days: Option<i32>,
    row_version: i32,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MesMasterItem {
    id: Uuid,
    code: String,
    name: String,
    #[schema(required)]
    lot_rule: Option<MesLotRule>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MesStandard {
    #[schema(value_type = Vec<Step>)]
    steps: Json<Vec<Step>>,
    row_version: i32,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MesRouting {
    id: Uuid,
    code: String,
    product_id: Uuid,
    #[schema(value_type = Vec<Operation>)]
    operations: Json<Vec<Operation>>,
    #[schema(value_type = Vec<Material>)]
    materials: Json<Vec<Material>>,
    #[schema(required)]
    standard: Option<MesStandard>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MesMasters {
    #[serde(flatten)]
    scope: MesScope,
    processes: Vec<MesProcess>,
    shifts: Vec<MesShift>,
    reasons: Vec<MesReason>,
    equipment: Vec<MesEquipment>,
    items: Vec<MesMasterItem>,
    work_centers: Vec<MesMaster>,
    routings: Vec<MesRouting>,
}

pub(super) async fn work_centers(
    tx: &mut Tx,
    org: Option<Uuid>,
) -> Result<Vec<MesMaster>, ApiProblem> {
    sqlx::query_as!(
        MesMaster,
        "SELECT id,code,name FROM manufacturing_work_centers WHERE org_id=$1 ORDER BY code",
        org
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    selected: Option<&str>,
) -> Result<MesMasters, ApiProblem> {
    let (mut tx, scope) = open(pool, session, Permission::ManufacturingManage, selected).await?;
    // 조직이 없으면 아래 조회는 모두 빈 목록이다.
    let org = scope.org_id;
    let processes = sqlx::query_as!(
        MesProcess,
        r#"SELECT id,code,name,active,row_version,setup_minutes,
                  trim_scale(cycle_seconds)::text AS "cycle_seconds!",instruction
           FROM mes_processes WHERE org_id=$1 ORDER BY code"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let shifts = sqlx::query_as!(
        MesShift,
        r#"SELECT id,code,name,active,row_version,to_char(starts_at,'HH24:MI') AS "starts_at!",
                  to_char(ends_at,'HH24:MI') AS "ends_at!",to_char(break_starts_at,'HH24:MI') AS break_starts_at,
                  to_char(break_ends_at,'HH24:MI') AS break_ends_at,weekdays
           FROM mes_shifts WHERE org_id=$1 ORDER BY code"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let reasons = sqlx::query_as!(
        MesReason,
        "SELECT id,code,name,active,row_version,kind,loss FROM mes_reasons WHERE org_id=$1 ORDER BY kind,code",
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let equipment = sqlx::query_as!(
        MesEquipment,
        r#"SELECT e.id,e.code,e.name,l.work_center_id AS "work_center_id?" FROM maintenance_equipment e
           LEFT JOIN mes_equipment l ON l.equipment_id=e.id WHERE e.org_id=$1 ORDER BY e.code"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let items = sqlx::query!(
        r#"SELECT i.id,i.code,i.name,r.prefix AS "prefix?",r.period AS "period?",r.digits AS "digits?",
                  r.shelf_life_days,r.row_version AS "row_version?"
           FROM manufacturing_items i LEFT JOIN mes_lot_rules r ON r.item_id=i.id WHERE i.org_id=$1 ORDER BY i.code"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .into_iter()
    .map(|r| MesMasterItem {
        id: r.id,
        code: r.code,
        name: r.name,
        lot_rule: r
            .prefix
            .zip(r.period)
            .zip(r.digits.zip(r.row_version))
            .map(|((prefix, period), (digits, row_version))| MesLotRule {
                prefix,
                period,
                digits,
                shelf_life_days: r.shelf_life_days,
                row_version,
            }),
    })
    .collect();
    let work_centers = work_centers(&mut tx, org).await?;
    let routings = sqlx::query!(
        r#"SELECT r.id,r.code,b.product_id,r.operations AS "operations: Json<Vec<Operation>>",
                  b.materials AS "materials: Json<Vec<Material>>",s.steps AS "steps?: Json<Vec<Step>>",
                  s.row_version AS "row_version?"
           FROM manufacturing_routings r JOIN manufacturing_boms b ON b.id=r.bom_id
           LEFT JOIN mes_work_standards s ON s.routing_id=r.id WHERE r.org_id=$1 ORDER BY r.code"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .into_iter()
    .map(|r| MesRouting {
        id: r.id,
        code: r.code,
        product_id: r.product_id,
        operations: r.operations,
        materials: r.materials,
        standard: r
            .steps
            .zip(r.row_version)
            .map(|(steps, row_version)| MesStandard { steps, row_version }),
    })
    .collect();
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(MesMasters {
        scope,
        processes,
        shifts,
        reasons,
        equipment,
        items,
        work_centers,
        routings,
    })
}

#[cfg(test)]
mod tests {
    use super::minutes_after;

    #[test]
    fn a_break_is_measured_from_the_shift_start_across_midnight() {
        assert_eq!(minutes_after("22:00", "06:00", true), 480);
        assert_eq!(minutes_after("22:00", "23:30", false), 90);
        assert_eq!(minutes_after("22:00", "00:30", true), 150);
        assert_eq!(minutes_after("08:00", "08:00", true), 1440);
        assert_eq!(minutes_after("08:00", "08:00", false), 0);
        // 근무 시작 전 휴식은 거의 하루 뒤로 계산되어 근무 시간을 벗어난다.
        assert_eq!(minutes_after("08:00", "07:00", false), 1380);
    }
}
