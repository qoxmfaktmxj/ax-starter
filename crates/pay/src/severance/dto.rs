use ax_kernel::{
    ApiProblem,
    validate::{is_uuid, js_trim},
};
use ax_rules::severance::{SeveranceAmount, SeveranceEvidence, work_date};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;

#[derive(Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct SeveranceCommand {
    #[schema(format=Uuid)]
    pub request_id: String,
    #[schema(format=Uuid)]
    pub case_id: String,
    #[serde(flatten)]
    pub action: SeveranceAction,
}

#[derive(Serialize, Deserialize, ToSchema)]
#[serde(tag = "action", rename_all = "lowercase", deny_unknown_fields)]
pub(super) enum SeveranceAction {
    #[serde(rename_all = "camelCase")]
    Calculate {
        #[schema(required, minimum = 1)]
        row_version: Option<i64>,
        evidence: Box<SeveranceEvidence>,
    },
    #[serde(rename_all = "camelCase")]
    Finalize {
        #[schema(minimum = 1)]
        row_version: i64,
        reviewed: bool,
    },
    #[serde(rename_all = "camelCase")]
    Settle {
        #[schema(minimum = 1)]
        row_version: i64,
        reviewed: bool,
        payout: SeverancePayout,
    },
}

#[derive(Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SeverancePayout {
    #[schema(format=Date)]
    pub payout_date: String,
    #[schema(required)]
    pub irp_transfer: Option<SeveranceAmount>,
}

fn normalize(value: &mut Value) {
    match value {
        Value::Object(obj) => {
            for (key, item) in obj {
                if matches!(key.as_str(), "serviceEvidenceRef" | "evidenceRef")
                    && let Value::String(text) = item
                {
                    *text = js_trim(text).to_owned();
                } else {
                    normalize(item);
                }
            }
        }
        Value::Array(rows) => rows.iter_mut().for_each(normalize),
        Value::Number(n) if n.is_f64() => {
            if let Some(v) = n.as_f64()
                && v.fract() == 0.
                && v.abs() <= 9_007_199_254_740_991.
            {
                *value = Value::from(v as i64);
            }
        }
        _ => {}
    }
}

fn version(v: i64) -> bool {
    (1..=9_007_199_254_740_991).contains(&v)
}

impl SeveranceCommand {
    pub fn parse(mut body: Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("퇴직금 대상, 산정 기준과 증빙 입력을 확인하세요.");
        normalize(&mut body);
        let cmd = Self::deserialize(&body).map_err(|_| invalid())?;
        // 필수 nullable 키의 누락, optional 키의 null, 배열로 보낸 객체도 거절한다.
        if !is_uuid(&cmd.request_id) || !is_uuid(&cmd.case_id) || cmd.hash_input() != body {
            return Err(invalid());
        }
        let valid = match &cmd.action {
            SeveranceAction::Calculate {
                row_version,
                evidence,
            } => row_version.is_none_or(version) && evidence.valid(true),
            SeveranceAction::Finalize {
                row_version,
                reviewed,
            } => version(*row_version) && *reviewed,
            SeveranceAction::Settle {
                row_version,
                reviewed,
                payout,
            } => {
                version(*row_version)
                    && *reviewed
                    && work_date(&payout.payout_date)
                    && payout
                        .irp_transfer
                        .as_ref()
                        .is_none_or(|v| v.valid() && v.amount != "0")
            }
        };
        if !valid {
            return Err(invalid());
        }
        Ok(cmd)
    }

    pub fn hash_input(&self) -> Value {
        json!(self)
    }

    pub fn audit(&self) -> (&'static str, &'static [&'static str]) {
        match &self.action {
            SeveranceAction::Calculate { .. } => {
                ("severance.calculate", &["snapshot", "rowVersion"])
            }
            SeveranceAction::Finalize { .. } => (
                "severance.finalize",
                &["finalizedBy", "finalizedAt", "rowVersion"],
            ),
            SeveranceAction::Settle { .. } => (
                "severance.settle",
                &[
                    "settlement",
                    "journalId",
                    "settledBy",
                    "settledAt",
                    "rowVersion",
                ],
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::command;
    #[test]
    fn hashes_match_ts_vectors() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/retirement.json"
        ))
        .unwrap();
        let mut count = 0;
        for op in fixture["operations"].as_array().unwrap() {
            if !op["operation"].as_str().unwrap().starts_with("severance.") {
                continue;
            }
            for case in op["cases"].as_array().unwrap() {
                let cmd = SeveranceCommand::parse(case["body"].clone()).unwrap();
                assert_eq!(op["operation"], cmd.audit().0);
                let input = cmd.hash_input();
                assert_eq!(
                    command::stringify(&input),
                    case["serialized"],
                    "{}",
                    case["name"]
                );
                assert_eq!(command::digest(&input), case["sha256"]);
                count += 1;
            }
        }
        assert_eq!(count, 15);
    }
}
