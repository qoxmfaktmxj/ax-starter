use std::collections::HashSet;

use ax_kernel::{
    ApiProblem,
    http::search_params,
    validate::{Fields, is_uuid, js_number_value, js_trim},
};
use ax_rules::leave_accrual::{Eligibility, Kind, Month, ReviewCondition, Schedule};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;

pub(super) struct Query {
    pub manage: bool,
    pub employee_id: Option<String>,
    pub policy_id: Option<String>,
    pub kind: Option<Kind>,
    pub cycle: Option<i32>,
}

impl Query {
    pub fn parse(raw: Option<&str>) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("법정 연차 조회 조건을 확인하세요.");
        let obj = search_params(raw);
        let mut f = Fields::new(&obj);
        let manage = match obj.get("view") {
            Some(v) if v == "manage" => true,
            Some(v) if v != "self" => return Err(invalid()),
            _ => false,
        };
        let employee_id = f.optional_uuid("employeeId").ok_or_else(invalid)?;
        let policy_id = f.optional_uuid("policyId").ok_or_else(invalid)?;
        let kind = obj
            .get("kind")
            .map(Kind::deserialize)
            .transpose()
            .map_err(|_| invalid())?;
        let cycle = if obj.contains_key("cycle") {
            let n = f
                .checked_int("cycle", js_number_value(obj.get("cycle")), 1., Some(100.))
                .ok_or_else(invalid)?;
            Some(i32::try_from(n).map_err(|_| invalid())?)
        } else {
            None
        };
        if f.failed() {
            return Err(invalid());
        }
        Ok(Self {
            manage,
            employee_id,
            policy_id,
            kind,
            cycle,
        })
    }
}

#[derive(Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schema(as = LeaveAccrualAttendance)]
pub(super) struct Attendance {
    #[schema(min_length = 1, max_length = 500)]
    reference: String,
    #[schema(max_items = 12)]
    pub months: Vec<Month>,
}

#[derive(Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schema(as = LeaveAccrualManualMatch)]
pub(super) struct ManualMatch {
    #[schema(format = Uuid)]
    pub grant_id: String,
    #[schema(minimum = 1, maximum = 525600)]
    pub minutes: i32,
}

#[derive(Serialize, Deserialize, ToSchema, PartialEq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[schema(as = LeaveAccrualManualDecision)]
enum ManualDecision {
    NoOverlap,
    Matched,
}

// 필드 순서는 Zod 파싱 결과와 동일하다. UUID의 대소문자도 요청 해시에 포함된다.
#[derive(Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schema(as = ReviewLeaveAccrualCommand)]
pub(super) struct ReviewCommand {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub employee_id: String,
    #[schema(format = Uuid)]
    pub policy_id: String,
    pub kind: Kind,
    #[schema(minimum = 1, maximum = 100)]
    pub cycle: i32,
    #[schema(pattern = "^[a-f0-9]{64}$")]
    pub version: String,
    pub eligibility: Eligibility,
    #[schema(min_length = 1, max_length = 500)]
    employment_evidence: String,
    pub schedule: Schedule,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub attendance: Option<Attendance>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, max_items = 5)]
    pub review_conditions: Option<Vec<ReviewCondition>>,
    manual_decision: ManualDecision,
    #[schema(max_items = 100)]
    pub manual_matches: Vec<ManualMatch>,
    #[schema(min_length = 1, max_length = 500)]
    pub note: String,
}

#[derive(Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schema(as = ApplyLeaveAccrualCommand)]
pub(super) struct ApplyCommand {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub review_id: String,
    #[schema(pattern = "^[a-f0-9]{64}$")]
    pub version: String,
}

fn version(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn source(s: &str) -> bool {
    (1..=500).contains(&s.chars().count())
}

// JS에서는 1.0과 1이 같은 정수다. trim은 출처, 비고에만 적용한다.
fn normalize(value: &mut Value) {
    match value {
        Value::Object(obj) => {
            for (key, item) in obj {
                if matches!(key.as_str(), "note" | "reference" | "employmentEvidence")
                    && let Value::String(s) = item
                {
                    *s = js_trim(s).to_owned();
                } else {
                    normalize(item);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(normalize),
        Value::Number(n) if n.is_f64() => {
            if let Some(v) = n.as_f64()
                && v.fract() == 0.0
                && (0.0..=525600.0).contains(&v)
            {
                *value = Value::from(v as i32);
            }
        }
        _ => {}
    }
}

impl ReviewCommand {
    pub fn parse(mut body: Value) -> Result<Self, ApiProblem> {
        let invalid =
            || ApiProblem::invalid("출근 증빙, 연차 대상 및 수동 부여 대사 내역을 확인하세요.");
        normalize(&mut body);
        let cmd = Self::deserialize(&body).map_err(|_| invalid())?;
        let mut ids = HashSet::new();
        // 구조체를 배열로 보내거나 선택 항목에 null을 넣으면 Zod는 거절한다.
        if cmd.hash_input() != body
            || !is_uuid(&cmd.request_id)
            || !is_uuid(&cmd.employee_id)
            || !is_uuid(&cmd.policy_id)
            || !(1..=100).contains(&cmd.cycle)
            || !version(&cmd.version)
            || !source(&cmd.employment_evidence)
            || !source(&cmd.note)
            || !cmd.schedule.valid()
            || cmd.attendance.as_ref().is_some_and(|a| {
                !source(&a.reference) || a.months.len() > 12 || !a.months.iter().all(Month::valid)
            })
            || cmd.review_conditions.as_ref().is_some_and(|v| v.len() > 5)
            || cmd.manual_matches.len() > 100
            || (cmd.manual_decision == ManualDecision::Matched) == cmd.manual_matches.is_empty()
            || !cmd.manual_matches.iter().all(|m| {
                is_uuid(&m.grant_id) && (1..=525600).contains(&m.minutes) && ids.insert(&m.grant_id)
            })
        {
            return Err(invalid());
        }
        Ok(cmd)
    }

    pub fn hash_input(&self) -> Value {
        json!(self)
    }
}

impl ApplyCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("연차 검토 결과와 기준 버전을 확인하세요.");
        let cmd = Self::deserialize(body).map_err(|_| invalid())?;
        if !body.is_object()
            || !is_uuid(&cmd.request_id)
            || !is_uuid(&cmd.review_id)
            || !version(&cmd.version)
        {
            return Err(invalid());
        }
        Ok(cmd)
    }

    pub fn hash_input(&self) -> Value {
        json!(self)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use ax_kernel::command;

    fn operations() -> Vec<Value> {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../kernel/tests/fixtures/command-vectors/leave.json"
        ))
        .unwrap();
        fixture["operations"].as_array().unwrap().clone()
    }

    #[test]
    fn hash_input_matches_ts_vectors() {
        let mut counts = [0, 0];
        for op in operations() {
            for case in op["cases"].as_array().unwrap() {
                let input = match op["operation"].as_str().unwrap() {
                    "leave.statutory.review" => {
                        counts[0] += 1;
                        ReviewCommand::parse(case["body"].clone())
                            .unwrap()
                            .hash_input()
                    }
                    "leave.statutory.apply" => {
                        counts[1] += 1;
                        ApplyCommand::parse(&case["body"]).unwrap().hash_input()
                    }
                    _ => continue,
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
        assert_eq!(counts, [8, 1]);
    }

    #[test]
    fn review_rejects_null_array_objects_and_duplicate_grants() {
        let mut body = operations()
            .into_iter()
            .find(|op| op["operation"] == "leave.statutory.review")
            .unwrap()["cases"][0]["body"]
            .clone();
        body["cycle"] = json!(1.0);
        body["note"] = json!(format!("  {} ", "😀".repeat(500)));
        body["attendance"]["months"][0]["deemedEvidence"][0]["reference"] = json!("😀".repeat(160));
        assert!(ReviewCommand::parse(body.clone()).is_ok());
        let mut long = body.clone();
        long["attendance"]["months"][0]["deemedEvidence"][0]["reference"] = json!("😀".repeat(161));
        assert!(ReviewCommand::parse(long).is_err());
        body["note"] = json!("😀".repeat(501));
        assert!(ReviewCommand::parse(body.clone()).is_err());
        body["note"] = json!("ok");
        let mut invalid = body.clone();
        invalid["attendance"] = Value::Null;
        assert!(ReviewCommand::parse(invalid).is_err());
        let id = body["manualMatches"][0]["grantId"].clone();
        body["manualMatches"][1] = json!([id, 1]);
        assert!(ReviewCommand::parse(body.clone()).is_err());
        body["manualMatches"][1] = body["manualMatches"][0].clone();
        assert!(ReviewCommand::parse(body).is_err());
    }
}
