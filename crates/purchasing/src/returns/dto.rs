use ax_kernel::{
    ApiProblem,
    validate::{Fields, expect_object, js_number, not_object},
};
use ax_ops::manufacturing::quantity::matches_decimal;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ReturnLot {
    #[schema(format = Uuid)]
    pub lot_id: String,
    #[schema(pattern = r"^\d{1,12}(\.\d{1,6})?$")]
    pub quantity: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PurchaseReturnCommand {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub receipt_id: String,
    #[schema(minimum = 1, maximum = 2147483647)]
    pub quantity: i32,
    #[schema(min_length = 1, max_length = 200)]
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, min_items = 1, max_items = 50)]
    pub lot_allocations: Option<Vec<ReturnLot>>,
}

fn allocations(f: &mut Fields<'_>) -> Option<Vec<ReturnLot>> {
    let values = f.array("lotAllocations", 1, 50)?;
    let mut seen = HashSet::new();
    let mut valid_types = true;
    let mut result = Vec::new();
    for (index, value) in values.iter().enumerate() {
        let path = [Value::from("lotAllocations"), Value::from(index)];
        let Some(obj) = value.as_object() else {
            valid_types = false;
            f.abort_path(path.to_vec(), not_object(Some(value)));
            continue;
        };
        let mut row = Fields::new(obj);
        let lot_id = row.uuid("lotId");
        let quantity = row.pattern(
            "quantity",
            |s| matches_decimal(s, 12, false),
            r"/^\d{1,12}(\.\d{1,6})?$/",
        );
        if let Some(raw) = value["quantity"].as_str() {
            let number = js_number(raw);
            if number.is_nan() || number <= 0.0 {
                row.fail("quantity", "Invalid input")
            }
        }
        row.strict(&["lotId", "quantity"]);
        valid_types &= !row.aborted();
        if let Some(id) = value["lotId"].as_str() {
            seen.insert(id);
        }
        f.nest(&path, row);
        if let (Some(lot_id), Some(quantity)) = (lot_id, quantity) {
            result.push(ReturnLot { lot_id, quantity })
        }
    }
    if valid_types && seen.len() != values.len() {
        f.fail("lotAllocations", "Invalid input")
    }
    Some(result)
}

impl PurchaseReturnCommand {
    pub fn parse(raw: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(raw)?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId");
        let receipt_id = f.uuid("receiptId");
        let quantity = crate::dto::quantity(&mut f);
        let reason = f.trimmed("reason", 1, 200);
        let lot_allocations = if obj.contains_key("lotAllocations") {
            allocations(&mut f)
        } else {
            None
        };
        f.strict(&[
            "requestId",
            "receiptId",
            "quantity",
            "reason",
            "lotAllocations",
        ]);
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                receipt_id: receipt_id?,
                quantity: quantity?,
                reason: reason?,
                lot_allocations,
            })
        })
    }
    pub fn hash_input(&self) -> Value {
        json!(self)
    }
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PurchaseReturnWorkspace {
    pub rows: Vec<ReturnReceipt>,
    pub has_next: bool,
    pub returns: Vec<PurchaseReturn>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReturnReceipt {
    pub receipt_id: Uuid,
    #[schema(format = DateTime)]
    pub received_at: String,
    pub order_number: String,
    pub supplier: String,
    pub organization: String,
    pub code: String,
    pub name: String,
    pub unit: String,
    pub received: i32,
    pub returned: i32,
    pub returnable: i32,
    pub posted: bool,
    #[schema(required = true)]
    pub warehouse: Option<String>,
    #[schema(required = true)]
    pub valuation_amount: Option<String>,
    #[schema(required = true)]
    pub invoice: Option<ReturnInvoice>,
    pub lots: Vec<ReturnableLot>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReturnInvoice {
    pub id: Uuid,
    pub reference: String,
    pub unit_price: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReturnableLot {
    pub lot_id: Uuid,
    pub code: String,
    pub returnable: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PurchaseReturn {
    pub id: Uuid,
    pub number: String,
    pub receipt_id: Uuid,
    pub quantity: i32,
    #[schema(required = true)]
    pub cost: Option<String>,
    pub reason: String,
    #[schema(format = DateTime)]
    pub created_at: String,
    #[schema(required = true)]
    pub debit_note: Option<PurchaseDebitNote>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct PurchaseDebitNote {
    pub id: Uuid,
    pub amount: String,
    pub applied: String,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::command;
    #[test]
    fn return_hashes_match_ts_call_sites() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/purchasing.json"
        ))
        .unwrap();
        let cases = vectors["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|g| g["operation"] == "purchase.return.create")
            .unwrap()["cases"]
            .as_array()
            .unwrap();
        assert_eq!(cases.len(), 3);
        for case in cases {
            let input = PurchaseReturnCommand::parse(&case["body"])
                .unwrap()
                .hash_input();
            assert_eq!(command::stringify(&input), case["serialized"]);
            assert_eq!(command::digest(&input), case["sha256"]);
        }
    }

    #[test]
    fn return_quantity_and_lot_validation_preserves_decimal_text() {
        let id = "11111111-1111-4111-8111-111111111111";
        let mut body = json!({"requestId":id,"receiptId":id,"quantity":2,"reason":"불량"});
        assert!(PurchaseReturnCommand::parse(&body).is_ok());
        for q in [json!(0), json!(1.5)] {
            body["quantity"] = q;
            assert!(PurchaseReturnCommand::parse(&body).is_err());
        }
        body["quantity"] = json!(2);
        let lot = json!({"lotId":id,"quantity":"0002.000000"});
        body["lotAllocations"] = json!([lot]);
        assert_eq!(
            PurchaseReturnCommand::parse(&body).unwrap().hash_input(),
            body
        );
        body["lotAllocations"] = json!([lot, lot]);
        assert!(PurchaseReturnCommand::parse(&body).is_err());
        body["lotAllocations"] = json!([{"lotId":id,"quantity":"-1"}]);
        let issues = PurchaseReturnCommand::parse(&body)
            .unwrap_err()
            .issues
            .unwrap();
        assert_eq!(issues.len(), 2);
        assert_eq!(issues[0]["path"], json!(["lotAllocations", 0, "quantity"]));
    }
}
