use ax_kernel::{
    ApiProblem,
    http::search_param,
    validate::{
        Fields, expect_object, is_uuid, js_number, js_trim, not_object, validation_problem,
    },
};
use serde::Serialize;
use serde_json::{Value, json};
use utoipa::ToSchema;

use crate::dto::page_number;

pub(super) fn selection(raw: Option<&str>) -> Result<(Option<String>, i64), ApiProblem> {
    let org = search_param(raw, "orgId");
    if org.as_deref().is_some_and(|s| !is_uuid(s)) {
        return Err(validation_problem([(vec![], "Invalid UUID".to_owned())]));
    }
    Ok((org, page_number(raw)?))
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct InventoryValuationCommand {
    #[schema(pattern = "^open$")]
    action: String,
    #[schema(format=Uuid)]
    pub org_id: String,
    #[schema(format=Uuid)]
    pub request_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable=false,format=Uuid)]
    pub opening_journal_id: Option<String>,
    #[schema(min_length = 1, max_length = 200)]
    pub reference: String,
    #[schema(format=Uuid)]
    pub inventory_account_id: String,
    #[schema(format=Uuid)]
    pub received_not_billed_account_id: String,
    #[schema(format=Uuid)]
    pub cogs_account_id: String,
    #[schema(format=Uuid)]
    pub adjustment_account_id: String,
    #[schema(format=Uuid)]
    pub price_variance_account_id: String,
    pub balances: Vec<InventoryOpeningBalance>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct InventoryOpeningBalance {
    #[schema(format=Uuid)]
    pub item_id: String,
    #[schema(format=Uuid)]
    pub warehouse_id: String,
    #[schema(pattern = r"^\d{1,18}(\.\d{1,6})?$")]
    pub quantity: String,
    #[schema(pattern = r"^(0|[1-9]\d{0,15})$")]
    pub amount: String,
}

fn digits(s: &str, max: usize) -> bool {
    (1..=max).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
}

fn quantity(f: &mut Fields<'_>) -> Option<String> {
    let text = js_trim(f.string("quantity")?);
    let valid = match text.split_once('.') {
        Some((whole, frac)) => digits(whole, 18) && digits(frac, 6),
        None => digits(text, 18),
    };
    if !valid {
        f.fail(
            "quantity",
            r"Invalid string: must match pattern /^\d{1,18}(\.\d{1,6})?$/",
        );
    }
    let number = js_number(text);
    if number.is_nan() || number <= 0. {
        f.fail("quantity", "Invalid input");
    }
    Some(text.to_owned())
}

fn amount(f: &mut Fields<'_>) -> Option<String> {
    let text = js_trim(f.string("amount")?);
    if !digits(text, 16) || (text.len() > 1 && text.starts_with('0')) {
        f.fail(
            "amount",
            r"Invalid string: must match pattern /^(0|[1-9]\d{0,15})$/",
        );
    }
    Some(text.to_owned())
}

impl InventoryValuationCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(body)?;
        let mut f = Fields::new(obj);
        if body["action"] != "open" {
            f.abort("action", r#"Invalid input: expected "open""#);
        }
        let org_id = f.uuid("orgId");
        let request_id = f.uuid("requestId");
        let opening_journal_id = f.optional_uuid("openingJournalId");
        let reference = f.trimmed("reference", 1, 200);
        let inventory_account_id = f.uuid("inventoryAccountId");
        let received_not_billed_account_id = f.uuid("receivedNotBilledAccountId");
        let cogs_account_id = f.uuid("cogsAccountId");
        let adjustment_account_id = f.uuid("adjustmentAccountId");
        let price_variance_account_id = f.uuid("priceVarianceAccountId");
        let mut balances = Vec::new();
        if let Some(rows) = f.array("balances", 0, usize::MAX) {
            for (index, row) in rows.iter().enumerate() {
                let prefix = [Value::from("balances"), Value::from(index)];
                let Some(item) = row.as_object() else {
                    f.abort_path(prefix.to_vec(), not_object(Some(row)));
                    continue;
                };
                let mut line = Fields::new(item);
                if let (Some(item_id), Some(warehouse_id), Some(quantity), Some(amount)) = (
                    line.uuid("itemId"),
                    line.uuid("warehouseId"),
                    quantity(&mut line),
                    amount(&mut line),
                ) {
                    balances.push(InventoryOpeningBalance {
                        item_id,
                        warehouse_id,
                        quantity,
                        amount,
                    });
                }
                f.nest(&prefix, line);
            }
        }
        f.finish(|| {
            Some(Self {
                action: "open".to_owned(),
                org_id: org_id?,
                request_id: request_id?,
                opening_journal_id: opening_journal_id?,
                reference: reference?,
                inventory_account_id: inventory_account_id?,
                received_not_billed_account_id: received_not_billed_account_id?,
                cogs_account_id: cogs_account_id?,
                adjustment_account_id: adjustment_account_id?,
                price_variance_account_id: price_variance_account_id?,
                balances,
            })
        })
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

    #[test]
    fn hash_inputs_match_ts_vectors() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/manufacturing.json"
        ))
        .unwrap();
        let op = fixture["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|op| op["operation"] == "manufacturing.valuation.open")
            .unwrap();
        let cases = op["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 3);
        for case in cases {
            let cmd = InventoryValuationCommand::parse(&case["body"]).unwrap();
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

    #[test]
    fn nested_amount_and_quantity_errors_match_zod() {
        let mut obj = serde_json::Map::new();
        obj.insert("quantity".to_owned(), json!(" -1 "));
        obj.insert("amount".to_owned(), json!(" 01 "));
        let mut f = Fields::new(&obj);
        quantity(&mut f);
        amount(&mut f);
        let issues = f.finish(|| Some(())).unwrap_err().issues.unwrap();
        assert_eq!(issues.len(), 3);
        assert_eq!(issues[0]["path"], json!(["quantity"]));
        assert_eq!(issues[1]["message"], "Invalid input");
        assert_eq!(issues[2]["path"], json!(["amount"]));
    }
}
