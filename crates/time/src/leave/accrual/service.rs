use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    command,
    db::{Tx, db_error},
    time::{business_date, iso_date, server_time},
    write,
};
use ax_rules::leave_accrual::{
    AccrualResult, Eligibility, Input, Kind, Schedule, Status, derive_window,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    super::LeavePolicy,
    credits::{ManualGrant, Transfer, manual_credits},
    evidence::{AttendanceSource, RecordedMonth, attendance_evidence},
};

pub(super) fn denied() -> ApiProblem {
    ApiProblem::forbidden("법정 연차를 조회하거나 관리할 권한을 확인하세요.")
}

pub(super) fn can_manage(session: &Actor, current: &Actor) -> bool {
    session.data_scope == DataScope::All
        && current.data_scope == DataScope::All
        && write::has(session, current, Permission::LeaveManage)
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = LeaveAccrualEmployee)]
pub(super) struct Employee {
    pub id: Uuid,
    employee_no: String,
    name: String,
    #[serde(skip)]
    pub org_id: Uuid,
    org_name: String,
    #[schema(format = Date)]
    hire_date: String,
    #[schema(required = true, format = Date)]
    retired_on: Option<String>,
    #[serde(skip)]
    status: String,
    #[serde(skip)]
    row_version: i32,
}

pub(super) async fn person(
    tx: &mut Tx,
    id: Uuid,
    org: Option<Uuid>,
    writing: bool,
) -> Result<Employee, ApiProblem> {
    let row = if writing {
        sqlx::query_as!(Employee,
            r#"SELECT e.id,e.employee_no,e.name,e.org_id,o.name AS org_name,
                      e.hire_date::text AS "hire_date!",e.retired_on::text AS retired_on,e.status,e.row_version
               FROM employees e JOIN organizations o ON o.id=e.org_id
               WHERE e.id=$1 AND e.deleted_at IS NULL FOR UPDATE OF e"#, id
        ).fetch_optional(&mut **tx).await
    } else {
        sqlx::query_as!(Employee,
            r#"SELECT e.id,e.employee_no,e.name,e.org_id,o.name AS org_name,
                      e.hire_date::text AS "hire_date!",e.retired_on::text AS retired_on,e.status,e.row_version
               FROM employees e JOIN organizations o ON o.id=e.org_id
               WHERE e.id=$1 AND e.deleted_at IS NULL AND ($2::uuid IS NULL OR e.org_id=$2)"#, id, org
        ).fetch_optional(&mut **tx).await
    };
    row.map_err(|e| db_error(&e))?
        .ok_or_else(|| ApiProblem::not_found("연차를 조회할 사원을 찾을 수 없습니다."))
}

pub(super) struct Assessment {
    pub policy: LeavePolicy,
    pub recorded_months: Vec<RecordedMonth>,
    pub manual_grants: Vec<ManualGrant>,
    pub existing: Option<Uuid>,
    pub input: Input,
    pub version: String,
}

pub(super) async fn assessment(
    tx: &mut Tx,
    employee: &Employee,
    policy_id: Uuid,
    kind: Kind,
    cycle: i32,
) -> Result<Assessment, ApiProblem> {
    let today = business_date(server_time(tx).await?);
    let window = derive_window(&employee.hire_date, kind, cycle);
    let policy = sqlx::query_as!(
        LeavePolicy,
        "SELECT id, year, code, name, unit FROM leave_policies WHERE id=$1",
        policy_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .filter(|p| {
        window
            .as_ref()
            .is_none_or(|w| w.valid_from[..4].parse::<i32>() == Ok(p.year))
    })
    .ok_or_else(|| ApiProblem::invalid("연차 발생일이 속한 연도의 휴가 기준을 선택하세요."))?;
    let recorded_months = attendance_evidence(tx, employee.id, window.as_ref()).await?;
    let manual_grants = manual_credits(tx, employee.id, &policy, window.as_ref(), today).await?;
    let existing = if let Some(w) = &window {
        sqlx::query_scalar!(
            "SELECT id FROM leave_statutory_entitlements
             WHERE employee_id=$1 AND kind=$2 AND period_start=$3::text::date AND period_end=$4::text::date",
            employee.id, kind.as_str(), w.period_start, w.period_end
        ).fetch_optional(&mut **tx).await.map_err(|e| db_error(&e))?
    } else {
        None
    };
    let employed_on_grant_date = window
        .as_ref()
        .filter(|_| employee.status != "RETIRED" || employee.retired_on.is_some())
        .map(|w| {
            employee
                .retired_on
                .as_ref()
                .is_none_or(|date| date >= &w.valid_from)
        });
    let input = Input {
        kind,
        cycle,
        hire_date: employee.hire_date.clone(),
        as_of: iso_date(today),
        eligibility: Eligibility::Unknown,
        schedule: Schedule::Unknown {},
        employed_on_grant_date,
        months: recorded_months.iter().map(|r| r.month.clone()).collect(),
        review_conditions: None,
    };
    // TS의 조회 열 순서와 JSON.stringify에서 undefined인 existing의 생략을 보존한다.
    let mut basis = json!({
        "employee": {
            "id": employee.id, "employeeNo": employee.employee_no, "name": employee.name,
            "orgId": employee.org_id, "orgName": employee.org_name, "hireDate": employee.hire_date,
            "retiredOn": employee.retired_on, "status": employee.status, "rowVersion": employee.row_version
        },
        "policy": policy, "input": input, "recordedMonths": recorded_months, "manualGrants": manual_grants
    });
    if let Some(id) = existing {
        basis["existing"] = json!({ "id": id });
    }
    let version = command::digest(&basis);
    Ok(Assessment {
        policy,
        recorded_months,
        manual_grants,
        existing,
        input,
        version,
    })
}

// 이전 검토에는 manualTransfers가 없을 수 있다. 조회와 반영에 필요한 저장 필드만 읽는다.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SavedEvidence {
    pub policy_id: Uuid,
    pub kind: Kind,
    pub cycle: i32,
    pub note: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot {
    pub evidence: SavedEvidence,
    pub result: AccrualResult,
    pub manual_offset_minutes: i32,
    #[serde(default)]
    pub manual_transfers: Vec<Transfer>,
    pub attendance_sources: Vec<AttendanceSource>,
}

impl Snapshot {
    pub fn eligible(&self) -> bool {
        let result = &self.result;
        result.status == Status::Eligible
            && result.minutes.is_some_and(|n| n > 0)
            && result.valid_from.is_some()
            && result.valid_through.is_some()
    }
}
