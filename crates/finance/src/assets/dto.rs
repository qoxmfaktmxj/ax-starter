//! 고정자산 명령과 실제 서비스 응답. 키 순서와 생략 여부는 TS Zod 결과와 같다.
use ax_kernel::{
    ApiProblem,
    http::search_param,
    validate::{Fields, expect_object, js_number, optional, validation_problem},
};
use serde::Serialize;
use serde_json::{Map, Value};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{accounts::FinanceAccount, dto::amount};

pub(super) fn page(query: Option<&str>) -> Result<i64, ApiProblem> {
    let Some(raw) = search_param(query, "page") else {
        return Ok(1);
    };
    let obj = Map::new();
    let mut f = Fields::new(&obj);
    let page = f.checked_int("page", js_number(&raw), 1., Some(100_000.));
    f.finish(|| page).map_err(|problem| {
        let Some(issues) = problem.issues.as_deref() else {
            return problem;
        };
        validation_problem(
            issues
                .iter()
                .filter_map(|i| Some((vec![], i["message"].as_str()?.to_owned()))),
        )
    })
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum AssetCommand {
    Class(AssetClassInput),
    Acquire(AssetAcquisitionInput),
    Depreciate(AssetDepreciationInput),
    Dispose(AssetDisposalInput),
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetClassInput {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(min_length = 1, max_length = 24)]
    pub code: String,
    #[schema(min_length = 1, max_length = 100)]
    pub name: String,
    #[schema(minimum = 1, maximum = 600)]
    pub months: i32,
    #[schema(format = Uuid)]
    pub asset_account: String,
    #[schema(format = Uuid)]
    pub expense_account: String,
    #[schema(format = Uuid)]
    pub accumulated_account: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetAcquisitionInput {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(min_length = 1, max_length = 32)]
    pub code: String,
    #[schema(min_length = 1, max_length = 120)]
    pub name: String,
    #[schema(format = Uuid)]
    pub class_id: String,
    #[schema(format = Date)]
    pub acquired: String,
    #[schema(format = Date)]
    pub available: String,
    #[schema(pattern = "^(0|[1-9][0-9]{0,15})$")]
    pub cost: String,
    #[schema(pattern = "^(0|[1-9][0-9]{0,15})$")]
    pub residual: String,
    #[schema(format = Uuid)]
    pub cash_account: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetDepreciationInput {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub asset_id: String,
    #[schema(minimum = 1, maximum = 600)]
    pub expected_period: i32,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetDisposalInput {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub asset_id: String,
    #[schema(minimum = 0, maximum = 600)]
    pub expected_posted: i32,
    #[schema(pattern = "^(SALE|SCRAP)$")]
    pub kind: String,
    #[schema(format = Date)]
    pub date: String,
    #[schema(pattern = "^(0|[1-9][0-9]{0,15})$")]
    pub proceeds: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, pattern = "^(0|[1-9][0-9]{0,15})$")]
    pub vat_amount: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<String>, format = Uuid)]
    pub vat_account: Option<Option<String>>,
    #[schema(required = true, format = Uuid)]
    pub bank_account: Option<String>,
    #[schema(required = true, format = Uuid)]
    pub gain_loss_account: Option<String>,
    #[schema(min_length = 1, max_length = 160)]
    pub reference: String,
}

fn nullable_uuid(
    f: &mut Fields<'_>,
    obj: &Map<String, Value>,
    key: &str,
) -> Option<Option<String>> {
    optional(obj.get(key) != Some(&Value::Null), || f.uuid(key))
}

impl AssetCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(body)?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId");
        match body["type"].as_str() {
            Some("class") => {
                let code = f.trimmed("code", 1, 24);
                let name = f.trimmed("name", 1, 100);
                let months = f.int("months", 1., Some(600.));
                let asset_account = f.uuid("assetAccount");
                let expense_account = f.uuid("expenseAccount");
                let accumulated_account = f.uuid("accumulatedAccount");
                f.strict(&["type", "requestId", "code", "name", "months", "assetAccount", "expenseAccount", "accumulatedAccount"]);
                f.finish(|| {
                    Some(Self::Class(AssetClassInput {
                        request_id: request_id?,
                        code: code?,
                        name: name?,
                        months: months? as i32,
                        asset_account: asset_account?,
                        expense_account: expense_account?,
                        accumulated_account: accumulated_account?,
                    }))
                })
            }
            Some("acquire") => {
                let code = f.trimmed("code", 1, 32);
                let name = f.trimmed("name", 1, 120);
                let class_id = f.uuid("classId");
                let acquired = f.iso_date("acquired");
                let available = f.iso_date("available");
                let cost = amount(&mut f, "cost");
                let residual = amount(&mut f, "residual");
                let cash_account = f.uuid("cashAccount");
                f.strict(&["type", "requestId", "code", "name", "classId", "acquired", "available", "cost", "residual", "cashAccount"]);
                f.finish(|| {
                    Some(Self::Acquire(AssetAcquisitionInput {
                        request_id: request_id?,
                        code: code?,
                        name: name?,
                        class_id: class_id?,
                        acquired: acquired?,
                        available: available?,
                        cost: cost?,
                        residual: residual?,
                        cash_account: cash_account?,
                    }))
                })
            }
            Some("depreciate") => {
                let asset_id = f.uuid("assetId");
                let expected_period = f.int("expectedPeriod", 1., Some(600.));
                f.strict(&["type", "requestId", "assetId", "expectedPeriod"]);
                f.finish(|| {
                    Some(Self::Depreciate(AssetDepreciationInput {
                        request_id: request_id?,
                        asset_id: asset_id?,
                        expected_period: expected_period? as i32,
                    }))
                })
            }
            Some("dispose") => {
                let asset_id = f.uuid("assetId");
                let expected_posted = f.int("expectedPosted", 0., Some(600.));
                let kind = f.one_of("kind", &["SALE", "SCRAP"]);
                let date = f.iso_date("date");
                let proceeds = amount(&mut f, "proceeds");
                let vat_amount = optional(obj.contains_key("vatAmount"), || amount(&mut f, "vatAmount"));
                let vat_account = optional(obj.contains_key("vatAccount"), || nullable_uuid(&mut f, obj, "vatAccount"));
                let bank_account = nullable_uuid(&mut f, obj, "bankAccount");
                let gain_loss_account = nullable_uuid(&mut f, obj, "gainLossAccount");
                let reference = f.trimmed("reference", 1, 160);
                f.strict(&[
                    "type",
                    "requestId",
                    "assetId",
                    "expectedPosted",
                    "kind",
                    "date",
                    "proceeds",
                    "vatAmount",
                    "vatAccount",
                    "bankAccount",
                    "gainLossAccount",
                    "reference",
                ]);
                f.finish(|| {
                    Some(Self::Dispose(AssetDisposalInput {
                        request_id: request_id?,
                        asset_id: asset_id?,
                        expected_posted: expected_posted? as i32,
                        kind: kind?.to_owned(),
                        date: date?,
                        proceeds: proceeds?,
                        vat_amount: vat_amount?,
                        vat_account: vat_account?,
                        bank_account: bank_account?,
                        gain_loss_account: gain_loss_account?,
                        reference: reference?,
                    }))
                })
            }
            _ => Err(validation_problem([(
                vec![Value::from("type")],
                "Invalid discriminator value. Expected 'class' | 'acquire' | 'depreciate' | 'dispose'".to_owned(),
            )])),
        }
    }

    pub fn metadata(&self) -> (&'static str, &str, &'static str) {
        match self {
            Self::Class(c) => ("assets.class", &c.request_id, "class"),
            Self::Acquire(c) => ("assets.acquire", &c.request_id, "acquire"),
            Self::Depreciate(c) => ("assets.depreciate", &c.request_id, "depreciate"),
            Self::Dispose(c) => ("assets.dispose", &c.request_id, "dispose"),
        }
    }
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetClass {
    pub id: Uuid,
    pub code: String,
    pub name: String,
    pub months: i32,
    pub asset_account: Uuid,
    pub expense_account: Uuid,
    pub accumulated_account: Uuid,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetDisposal {
    pub asset_id: Uuid,
    pub kind: String,
    #[schema(format = Date)]
    pub date: String,
    pub proceeds: String,
    pub vat_amount: String,
    pub carrying_value: String,
    pub gain_loss: String,
    pub reference: String,
    pub journal_id: Uuid,
    #[schema(required = true)]
    pub journal_no: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetRow {
    pub id: Uuid,
    pub code: String,
    pub name: String,
    pub class_id: Uuid,
    #[schema(format = Date)]
    pub acquired: String,
    #[schema(format = Date)]
    pub available: String,
    pub cost: String,
    pub residual: String,
    pub months: i32,
    pub posted: i32,
    pub acquisition_journal_id: Uuid,
    pub class_name: String,
    #[schema(required = true)]
    pub disposal: Option<AssetDisposal>,
    pub book_value: String,
    #[schema(required = true, format = Date)]
    pub next_date: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetCharge {
    pub id: Uuid,
    pub asset_id: Uuid,
    pub period: i32,
    #[schema(format = Date)]
    pub date: String,
    pub amount: String,
    #[schema(required = true)]
    pub journal_id: Option<Uuid>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetView {
    pub classes: Vec<AssetClass>,
    pub accounts: Vec<FinanceAccount>,
    pub assets: Vec<AssetRow>,
    pub charges: Vec<AssetCharge>,
    pub page: i64,
    pub has_next: bool,
    #[schema(format = Date)]
    pub today: String,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use crate::dto::hash_input;
    use ax_kernel::command;

    #[test]
    fn hashes_match_ts_call_sites() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/assets.json"
        ))
        .unwrap();
        for (action, count) in [
            ("assets.class", 1),
            ("assets.acquire", 1),
            ("assets.depreciate", 1),
            ("assets.dispose", 6),
        ] {
            let group = vectors["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["operation"] == action)
                .unwrap();
            let cases = group["cases"].as_array().unwrap();
            assert_eq!(cases.len(), count);
            for case in cases {
                let cmd = AssetCommand::parse(&case["body"]).unwrap();
                assert_eq!(cmd.metadata().0, action);
                let input = hash_input(&cmd);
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
    fn pages_use_first_param_and_asset_limit() {
        assert_eq!(page(None).unwrap(), 1);
        assert_eq!(page(Some("page=100000&page=1")).unwrap(), 100000);
        let problem = page(Some("page=100001")).unwrap_err();
        assert_eq!(problem.issues.unwrap()[0]["path"], serde_json::json!([]));
    }
}
