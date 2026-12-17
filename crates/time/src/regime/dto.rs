//! 근로시간제 요청. safeParse 실패는 필드별 이슈 없이 업무별 422로 돌려준다.
use ax_kernel::{
    ApiProblem,
    validate::{Fields, js_trim},
};
use ax_rules::work_regimes::{Assignment, Fact, Resolution, Settlement};
use serde::Serialize;
use serde_json::{Map, Value, json};
use utoipa::ToSchema;

use crate::validation::{clock, work_date};

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkRegimeWorkspace {
    pub employee_no: String,
    pub name: String,
    #[schema(format = Date)]
    pub today: String,
    pub can_manage: bool,
    #[serde(rename = "self")]
    pub is_self: bool,
    pub assignments: Vec<WorkRegimeRow>,
    #[schema(value_type = Option<WorkRegimeReview>, required = true)]
    pub review: Value,
}

#[derive(Serialize, ToSchema)]
pub(super) struct WorkRegimeRow {
    pub id: uuid::Uuid,
    #[schema(value_type = Assignment)]
    pub assignment: Value,
}

// 이미 확정한 정산은 저장 당시의 JSON을 보존한다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct WorkRegimeReview {
    #[serde(flatten)]
    calculated: Settlement,
    assignment_id: uuid::Uuid,
    #[schema(format = Date)]
    from: String,
    #[schema(format = Date)]
    to: String,
    version: String,
    #[schema(format = DateTime, required = true)]
    closed_at: Option<String>,
    facts: Vec<Fact>,
    can_close: bool,
    can_close_with_review: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    review_resolution: Option<Resolution>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = AssignWorkRegimeCommand)]
pub(super) struct AssignCommand {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(min_length = 1, max_length = 20)]
    pub employee_no: String,
    #[schema(value_type = Assignment)]
    pub assignment: Value,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = CloseWorkRegimeCommand)]
pub(super) struct CloseCommand {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(min_length = 1, max_length = 20)]
    pub employee_no: String,
    #[schema(format = Uuid)]
    pub assignment_id: String,
    #[schema(min_length = 64, max_length = 64)]
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub review_resolution: Option<Resolution>,
}

impl AssignCommand {
    pub(super) fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("사원과 근로시간제 배정 입력을 확인하세요.");
        let obj = body.as_object().ok_or_else(invalid)?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId").ok_or_else(invalid)?;
        let employee_no = f.sized("employeeNo", 1, 20).ok_or_else(invalid)?.to_owned();
        let assignment = parse_assignment(&body["assignment"]).ok_or_else(invalid)?;
        f.strict(&["requestId", "employeeNo", "assignment"]);
        f.finish(|| {
            Some(Self {
                request_id,
                employee_no,
                assignment,
            })
        })
        .map_err(|_| invalid())
    }

    pub(super) fn hash_input(&self) -> Value {
        json!(self)
    }
}

impl CloseCommand {
    pub(super) fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let invalid =
            || ApiProblem::invalid("정산 대상, 버전과 조치 및 급여 검토 근거를 확인하세요.");
        let obj = body.as_object().ok_or_else(invalid)?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId").ok_or_else(invalid)?;
        let employee_no = f.sized("employeeNo", 1, 20).ok_or_else(invalid)?.to_owned();
        let assignment_id = f.uuid("assignmentId").ok_or_else(invalid)?;
        let version = f.exact("version", 64).ok_or_else(invalid)?.to_owned();
        let review_resolution = obj
            .get("reviewResolution")
            .map(|v| parse_resolution(v).ok_or_else(invalid))
            .transpose()?;
        f.strict(&[
            "requestId",
            "employeeNo",
            "assignmentId",
            "version",
            "reviewResolution",
        ]);
        f.finish(|| {
            Some(Self {
                request_id,
                employee_no,
                assignment_id,
                version,
                review_resolution,
            })
        })
        .map_err(|_| invalid())
    }

    pub(super) fn hash_input(&self) -> Value {
        json!(self)
    }
}

// 해시에는 Zod shape 순서대로 명시한 null은 넣고, 생략한 키는 넣지 않는다.
fn nullable<T: Serialize>(
    obj: &Map<String, Value>,
    out: &mut Value,
    key: &str,
    read: impl FnOnce() -> Option<T>,
) -> Option<()> {
    if let Some(raw) = obj.get(key) {
        out[key] = if raw.is_null() {
            Value::Null
        } else {
            json!(read()?)
        };
    }
    Some(())
}

fn parse_window(value: &Value) -> Option<Value> {
    let mut f = Fields::new(value.as_object()?);
    let start = clock(&mut f, "start")?;
    let end = clock(&mut f, "end")?;
    f.strict(&["start", "end"]);
    (!f.failed()).then(|| json!({"start":start,"end":end}))
}

fn parse_day(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    let mut f = Fields::new(obj);
    let date = work_date(&mut f, "date")?;
    let start = clock(&mut f, "start")?;
    let end = clock(&mut f, "end")?;
    let mut out = json!({"date":date,"start":start,"end":end});
    for key in ["breakStart", "breakEnd"] {
        nullable(obj, &mut out, key, || clock(&mut f, key))?;
    }
    nullable(obj, &mut out, "notifiedOn", || {
        work_date(&mut f, "notifiedOn")
    })?;
    // out에는 입력에 있는 계약 키만 넣었으므로 나머지 키가 있으면 strictObject 실패다.
    (!f.failed() && obj.len() == out.as_object()?.len()).then_some(out)
}

fn parse_assignment(value: &Value) -> Option<Value> {
    let obj = value.as_object()?;
    let mut f = Fields::new(obj);
    let kind = f.one_of(
        "kind",
        &[
            "SELECTIVE_STANDARD",
            "SELECTIVE_RND",
            "FLEXIBLE_2_WEEK",
            "FLEXIBLE_3_MONTH",
            "FLEXIBLE_6_MONTH",
        ],
    )?;
    let from = work_date(&mut f, "from")?;
    let to = work_date(&mut f, "to")?;
    let mut out = json!({"kind":kind,"from":from,"to":to});
    nullable(obj, &mut out, "agreementRef", || {
        f.trimmed("agreementRef", 1, 160)
    })?;
    nullable(obj, &mut out, "agreementDate", || {
        work_date(&mut f, "agreementDate")
    })?;
    for key in ["workRulesRef", "wageProtectionRef"] {
        nullable(obj, &mut out, key, || f.trimmed(key, 1, 160))?;
    }
    nullable(obj, &mut out, "wageProtectionMethod", || {
        f.one_of(
            "wageProtectionMethod",
            &["FILED", "REPRESENTATIVE_AGREEMENT"],
        )
    })?;
    out["eligibilityConfirmed"] = Value::Bool(value["eligibilityConfirmed"].as_bool()?);
    nullable(obj, &mut out, "standardDayMinutes", || {
        f.int("standardDayMinutes", 1.0, Some(1440.0))
    })?;
    nullable(obj, &mut out, "agreedTotalMinutes", || {
        f.int("agreedTotalMinutes", 1.0, Some(1440.0 * 185.0))
    })?;
    for key in ["coreWindow", "flexWindow"] {
        nullable(obj, &mut out, key, || parse_window(&value[key]))?;
    }
    let days = f
        .array("days", 1, 185)?
        .iter()
        .map(parse_day)
        .collect::<Option<Vec<_>>>()?;
    out["days"] = Value::Array(days);
    (!f.failed() && obj.len() == out.as_object()?.len()).then_some(out)
}

fn parse_resolution(value: &Value) -> Option<Resolution> {
    let mut f = Fields::new(value.as_object()?);
    let mut codes = Vec::new();
    for item in f.array("acceptedIssueCodes", 1, 30)? {
        let code = js_trim(item.as_str()?);
        if !(1..=80).contains(&code.chars().count()) || codes.contains(&code) {
            return None;
        }
        codes.push(code);
    }
    let action_memo = f.trimmed("actionMemo", 1, 2000)?;
    let payroll_review_memo = f.trimmed("payrollReviewMemo", 1, 2000)?;
    f.strict(&["acceptedIssueCodes", "actionMemo", "payrollReviewMemo"]);
    (!f.failed()).then(|| Resolution {
        accepted_issue_codes: codes.into_iter().map(str::to_owned).collect(),
        action_memo,
        payroll_review_memo,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::command;

    #[test]
    fn hashes_match_ts_call_sites() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/attendance.json"
        ))
        .unwrap();
        for (operation, count) in [
            ("attendance.regime.assign", 26),
            ("attendance.regime.close", 3),
        ] {
            let cases = fixture["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["operation"] == operation)
                .unwrap()["cases"]
                .as_array()
                .unwrap();
            assert_eq!(cases.len(), count);
            for case in cases {
                let body = &case["body"];
                let input = if operation == "attendance.regime.assign" {
                    AssignCommand::parse(body).unwrap().hash_input()
                } else {
                    CloseCommand::parse(body).unwrap().hash_input()
                };
                assert_eq!(
                    command::stringify(&input),
                    case["serialized"],
                    "{}",
                    case["name"]
                );
                assert_eq!(command::digest(&input), case["sha256"], "{}", case["name"]);
            }
        }
    }

    #[test]
    fn invalid_nested_values_do_not_reach_business_validation() {
        let mut assignment = json!({
            "kind":"FLEXIBLE_2_WEEK","from":"2024-02-29","to":"2024-03-01",
            "eligibilityConfirmed":true,
            "days":[{"date":"2024-02-29","start":"09:00","end":"12:00"}]
        });
        assert!(parse_assignment(&assignment).is_some());
        assignment["days"][0]["notifiedOn"] = json!("2025-02-29");
        assert!(parse_assignment(&assignment).is_none());
        assignment["days"][0]["notifiedOn"] = Value::Null;
        assignment["days"][0]["unknown"] = Value::Null;
        assert!(parse_assignment(&assignment).is_none());
        let resolution = json!({
            "acceptedIssueCodes":["A"," A "],"actionMemo":"조치","payrollReviewMemo":"검토"
        });
        assert!(parse_resolution(&resolution).is_none());
    }
}
