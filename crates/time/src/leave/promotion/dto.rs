//! TS packages/contracts/leave-promotion.ts. 명령 직렬화 순서는 Zod shape 순서다.
use crate::validation::work_date;
use ax_kernel::{
    ApiProblem,
    validate::{Fields, optional},
};
use ax_rules::leave_promotion::{
    LeavePromotionAction, LeavePromotionSchedule, LeavePromotionStatus, PlanState,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct LeavePromotionUsage {
    #[schema(format=Date)]
    pub date: String,
    #[schema(minimum = 1, maximum = 1440)]
    pub minutes: i32,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "camelCase")]
pub(super) enum LeavePromotionCommand {
    #[serde(rename_all = "camelCase")]
    IssueFirst {
        #[schema(format=Uuid)]
        request_id: String,
        #[schema(format=Uuid)]
        entitlement_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false, min_length = 1, max_length = 300)]
        outside_reason: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Acknowledge {
        #[schema(format=Uuid)]
        request_id: String,
        #[schema(format=Uuid)]
        notice_id: String,
    },
    #[serde(rename_all = "camelCase")]
    SubmitPlan {
        #[schema(format=Uuid)]
        request_id: String,
        #[schema(format=Uuid)]
        entitlement_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[schema(min_items = 1, max_items = 60)]
        entries: Vec<LeavePromotionUsage>,
    },
    #[serde(rename_all = "camelCase")]
    IssueSecond {
        #[schema(format=Uuid)]
        request_id: String,
        #[schema(format=Uuid)]
        entitlement_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[schema(min_items = 1, max_items = 60)]
        designations: Vec<LeavePromotionUsage>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false, min_length = 1, max_length = 300)]
        outside_reason: Option<String>,
    },
}

fn usages(f: &mut Fields<'_>, key: &str) -> Option<Vec<LeavePromotionUsage>> {
    let mut rows = Vec::new();
    for entry in f.array(key, 1, 60)? {
        let mut item = Fields::new(entry.as_object()?);
        let date = work_date(&mut item, "date")?;
        let minutes = item.int("minutes", 1.0, Some(1440.0))? as i32;
        item.strict(&["date", "minutes"]);
        if item.failed() || rows.iter().any(|r: &LeavePromotionUsage| r.date == date) {
            return None;
        }
        rows.push(LeavePromotionUsage { date, minutes });
    }
    Some(rows)
}

impl LeavePromotionCommand {
    pub(super) fn parse(body: &Value) -> Result<Self, ApiProblem> {
        Self::validated(body).ok_or_else(|| ApiProblem::invalid("사용촉진 입력 내용을 확인하세요."))
    }
    fn validated(body: &Value) -> Option<Self> {
        let obj = body.as_object()?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId")?;
        let reason = |f: &mut Fields<'_>| {
            optional(obj.contains_key("outsideReason"), || {
                f.trimmed("outsideReason", 1, 300)
            })
        };
        let cmd = match f.string("action")? {
            "issueFirst" => {
                f.strict(&["action", "requestId", "entitlementId", "outsideReason"]);
                Self::IssueFirst {
                    request_id,
                    entitlement_id: f.uuid("entitlementId")?,
                    outside_reason: reason(&mut f)?,
                }
            }
            "acknowledge" => {
                f.strict(&["action", "requestId", "noticeId"]);
                Self::Acknowledge {
                    request_id,
                    notice_id: f.uuid("noticeId")?,
                }
            }
            "submitPlan" => {
                f.strict(&[
                    "action",
                    "requestId",
                    "entitlementId",
                    "rowVersion",
                    "entries",
                ]);
                Self::SubmitPlan {
                    request_id,
                    entitlement_id: f.uuid("entitlementId")?,
                    row_version: f.positive("rowVersion", None)?,
                    entries: usages(&mut f, "entries")?,
                }
            }
            "issueSecond" => {
                f.strict(&[
                    "action",
                    "requestId",
                    "entitlementId",
                    "rowVersion",
                    "designations",
                    "outsideReason",
                ]);
                Self::IssueSecond {
                    request_id,
                    entitlement_id: f.uuid("entitlementId")?,
                    row_version: f.positive("rowVersion", None)?,
                    designations: usages(&mut f, "designations")?,
                    outside_reason: reason(&mut f)?,
                }
            }
            _ => return None,
        };
        (!f.failed()).then_some(cmd)
    }
    pub(super) fn hash_input(&self) -> Value {
        json!(self)
    }

    pub(super) fn metadata(&self) -> (&'static str, &str, &'static [&'static str]) {
        match self {
            Self::IssueFirst { request_id, .. } => (
                "leave.promotion.issueFirst",
                request_id,
                &["step", "remainingMinutes", "planDueOn", "inWindow"],
            ),
            Self::Acknowledge { request_id, .. } => {
                ("leave.promotion.acknowledge", request_id, &["readAt"])
            }
            Self::SubmitPlan { request_id, .. } => (
                "leave.promotion.submitPlan",
                request_id,
                &["plan", "rowVersion"],
            ),
            Self::IssueSecond { request_id, .. } => (
                "leave.promotion.issueSecond",
                request_id,
                &["step", "designations", "inWindow", "rowVersion"],
            ),
        }
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeavePromotionWorkspace {
    #[schema(format=Date)]
    pub today: String,
    pub can_manage: bool,
    pub can_self: bool,
    pub view: String,
    pub lots: Vec<LeavePromotionLot>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeavePromotionEmployee {
    pub id: Uuid,
    pub employee_no: String,
    pub name: String,
    pub org_name: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeavePromotionLot {
    pub entitlement_id: Uuid,
    pub row_version: i32,
    pub employee: LeavePromotionEmployee,
    pub kind: String,
    pub policy_code: String,
    #[schema(format=Date)]
    pub valid_from: String,
    #[schema(format=Date)]
    pub valid_through: String,
    pub minutes: i32,
    pub remaining_minutes: i32,
    pub schedule: LeavePromotionSchedule,
    pub notices: Vec<LeavePromotionNotice>,
    #[schema(required = true)]
    pub plan: Option<LeavePromotionPlan>,
    pub status: LeavePromotionStatus,
    pub next_action: LeavePromotionAction,
    #[schema(format=Date,required=true)]
    pub due_on: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeavePromotionNotice {
    pub id: Uuid,
    pub step: String,
    #[schema(format=DateTime)]
    pub issued_at: String,
    #[schema(format=Date)]
    pub issued_on: String,
    #[schema(format=Date)]
    pub window_start: String,
    #[schema(format=Date)]
    pub window_end: String,
    #[schema(format=Date,required=true)]
    pub plan_due_on: Option<String>,
    pub remaining_minutes: i32,
    #[schema(required = true)]
    pub required_minutes: Option<i32>,
    pub designations: Vec<LeavePromotionUsage>,
    pub in_window: bool,
    #[schema(required = true)]
    pub outside_reason: Option<String>,
    #[schema(format=DateTime,required=true)]
    pub read_at: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeavePromotionPlan {
    pub entries: Vec<LeavePromotionUsage>,
    pub minutes: i32,
    pub remaining_minutes: i32,
    #[schema(format=DateTime)]
    pub submitted_at: String,
    #[schema(format=Date)]
    pub submitted_on: String,
    pub on_time: bool,
}

impl LeavePromotionPlan {
    pub(super) fn state(&self) -> PlanState {
        PlanState {
            on_time: self.on_time,
            minutes: self.minutes,
            remaining_minutes: self.remaining_minutes,
        }
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeaveExpiryBasisList {
    #[schema(format=Date)]
    pub today: String,
    #[schema(format=Date)]
    pub from: String,
    #[schema(format=Date)]
    pub to: String,
    pub items: Vec<LeaveExpiryBasis>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeaveExpiryBasis {
    pub entitlement_id: Uuid,
    pub employee_id: Uuid,
    pub employee_no: String,
    pub org_id: Uuid,
    pub kind: String,
    pub policy_code: String,
    #[schema(format=Date)]
    pub valid_from: String,
    #[schema(format=Date)]
    pub valid_through: String,
    pub minutes: i32,
    pub manual_offset_minutes: i32,
    pub used_minutes: i64,
    pub pending_minutes: i64,
    pub unused_minutes: i32,
    #[schema(required = true)]
    pub unused_days: Option<f64>,
    #[schema(required = true)]
    pub payout_required: Option<bool>,
    #[schema(required = true)]
    pub daily_minutes: Option<i32>,
    pub daily_minutes_source: String,
    pub promotion: LeaveExpiryPromotion,
    pub rule_version: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeaveExpiryPromotion {
    pub status: LeavePromotionStatus,
    #[schema(format=Date,required=true)]
    pub first_issued_on: Option<String>,
    #[schema(required = true)]
    pub first_in_window: Option<bool>,
    #[schema(format=Date,required=true)]
    pub plan_submitted_on: Option<String>,
    #[schema(required = true)]
    pub plan_on_time: Option<bool>,
    #[schema(format=Date,required=true)]
    pub second_issued_on: Option<String>,
    #[schema(required = true)]
    pub second_in_window: Option<bool>,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::command;

    #[test]
    fn hashes_match_ts_call_sites() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../../kernel/tests/fixtures/command-vectors/leave.json"
        ))
        .unwrap();
        for (name, count) in [
            ("issueFirst", 2),
            ("acknowledge", 1),
            ("submitPlan", 2),
            ("issueSecond", 3),
        ] {
            let operation = format!("leave.promotion.{name}");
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
                let cmd = LeavePromotionCommand::parse(&case["body"]).unwrap();
                assert_eq!(cmd.metadata().0, operation);
                let input = cmd.hash_input();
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
    fn usages_are_unique_strict_and_bounded() {
        let mut body = json!({"action":"submitPlan","requestId":"11111111-1111-4111-8111-111111111111","entitlementId":"22222222-2222-4222-8222-222222222222","rowVersion":1,"entries":[{"date":"2027-03-10","minutes":480}]});
        assert!(LeavePromotionCommand::parse(&body).is_ok());
        for entries in [
            json!([{"date":"2027-03-10","minutes":480},{"date":"2027-03-10","minutes":240}]),
            json!([{"date":"2027-03-10","minutes":0}]),
            json!([{"date":"2027-03-10","minutes":1441}]),
            json!([{"date":"2027-03-10","minutes":480,"extra":false}]),
            json!([{"date":"2027-02-29","minutes":480}]),
            json!([]),
        ] {
            body["entries"] = entries;
            assert!(LeavePromotionCommand::parse(&body).is_err());
        }
    }
}
