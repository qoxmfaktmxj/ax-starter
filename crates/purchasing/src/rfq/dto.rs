use crate::{
    dto::lines,
    orders::{PurchaseOrderSummary, PurchaseSupplier},
};
use ax_kernel::{
    ApiProblem,
    validate::{
        Fields, expect_object, is_iso_date, is_uuid, optional, received, validation_problem,
    },
};
use ax_rules::purchasing_rfq::RfqQuoteLine;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RfqCreate {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub approval_id: String,
    #[schema(min_items = 2, max_items = 10)]
    pub supplier_ids: Vec<String>,
}

impl RfqCreate {
    pub fn parse(raw: &Value) -> Result<Self, ApiProblem> {
        let mut f = Fields::new(expect_object(raw)?);
        let request_id = f.uuid("requestId");
        let approval_id = f.uuid("approvalId");
        let mut supplier_ids = Vec::new();
        if let Some(rows) = f.array("supplierIds", 2, 10) {
            let mut wrong_type = false;
            for (i, value) in rows.iter().enumerate() {
                let path = vec![Value::from("supplierIds"), Value::from(i)];
                if let Some(id) = value.as_str() {
                    if !is_uuid(id) {
                        f.fail_path(path, "Invalid UUID")
                    }
                    supplier_ids.push(id.to_owned());
                } else {
                    wrong_type = true;
                    f.abort_path(
                        path,
                        format!(
                            "Invalid input: expected string, received {}",
                            received(Some(value))
                        ),
                    );
                }
            }
            if !wrong_type && supplier_ids.iter().collect::<HashSet<_>>().len() != rows.len() {
                f.fail("supplierIds", "Invalid input")
            }
        }
        f.strict(&["requestId", "approvalId", "supplierIds"]);
        // 이 명령은 JS의 기본 문자열 정렬로 공급사 ID를 정렬한다.
        supplier_ids.sort();
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                approval_id: approval_id?,
                supplier_ids,
            })
        })
    }
    pub fn hash_input(&self) -> Value {
        json!({"approvalId":self.approval_id,"supplierIds":self.supplier_ids})
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum RfqCommand {
    #[serde(rename_all = "camelCase")]
    Quote {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[schema(format = Uuid)]
        supplier_id: String,
        #[schema(format = Date)]
        valid_until: String,
        #[schema(min_items = 1, max_items = 100)]
        lines: Vec<RfqQuoteLine>,
    },
    #[serde(rename_all = "camelCase")]
    Select {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[schema(format = Uuid)]
        quote_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false, max_length = 200)]
        reason: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Order {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
}

impl RfqCommand {
    pub fn parse(raw: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(raw)?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId");
        let row_version = f.positive("rowVersion", None);
        match raw["action"].as_str() {
            Some("quote") => {
                let supplier_id = f.uuid("supplierId");
                let valid_until = f.string("validUntil");
                if let Some(date) = valid_until {
                    if !is_iso_date(date) {
                        f.fail("validUntil", "Invalid ISO date")
                    }
                    if date.starts_with("0000-") {
                        f.fail("validUntil", "Invalid input")
                    }
                }
                let lines = lines(&mut f, 1, |row, _| {
                    let source_line_id = row.uuid("sourceLineId");
                    let unit_price = row.pattern(
                        "unitPrice",
                        |v| {
                            (1..=12).contains(&v.len())
                                && !v.starts_with('0')
                                && v.bytes().all(|c| c.is_ascii_digit())
                        },
                        r"/^[1-9]\d{0,11}$/",
                    );
                    let lead_time_days = row.int("leadTimeDays", 0., Some(365.));
                    row.strict(&["sourceLineId", "unitPrice", "leadTimeDays"]);
                    Some(RfqQuoteLine {
                        source_line_id: source_line_id?,
                        unit_price: unit_price?,
                        lead_time_days: lead_time_days? as i32,
                    })
                });
                f.strict(&[
                    "action",
                    "requestId",
                    "rowVersion",
                    "supplierId",
                    "validUntil",
                    "lines",
                ]);
                f.finish(|| {
                    Some(Self::Quote {
                        request_id: request_id?,
                        row_version: row_version?,
                        supplier_id: supplier_id?,
                        valid_until: valid_until?.to_owned(),
                        lines: lines?,
                    })
                })
            }
            Some("select") => {
                let quote_id = f.uuid("quoteId");
                let reason = optional(obj.contains_key("reason"), || f.trimmed("reason", 0, 200));
                f.strict(&["action", "requestId", "rowVersion", "quoteId", "reason"]);
                f.finish(|| {
                    Some(Self::Select {
                        request_id: request_id?,
                        row_version: row_version?,
                        quote_id: quote_id?,
                        reason: reason?,
                    })
                })
            }
            Some("order") => {
                f.strict(&["action", "requestId", "rowVersion"]);
                f.finish(|| {
                    Some(Self::Order {
                        request_id: request_id?,
                        row_version: row_version?,
                    })
                })
            }
            _ => Err(validation_problem([(
                vec![Value::from("action")],
                "Invalid discriminator value. Expected 'quote' | 'select' | 'order'".to_owned(),
            )])),
        }
    }

    pub fn metadata(&self) -> (&'static str, &str, i64, &'static [&'static str]) {
        match self {
            Self::Quote {
                request_id,
                row_version,
                ..
            } => ("purchase.rfq.quote", request_id, *row_version, &["quotes"]),
            Self::Select {
                request_id,
                row_version,
                ..
            } => (
                "purchase.rfq.select",
                request_id,
                *row_version,
                &["status", "selectedQuoteId", "selectionReason"],
            ),
            Self::Order {
                request_id,
                row_version,
            } => (
                "purchase.rfq.order",
                request_id,
                *row_version,
                &["status", "orderId"],
            ),
        }
    }

    pub fn hash_input(&self, id: &str) -> Value {
        #[derive(Serialize)]
        struct Payload<'a> {
            id: &'a str,
            #[serde(flatten)]
            input: &'a RfqCommand,
        }
        json!(Payload { id, input: self })
    }
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct RfqWorkspace {
    pub rows: Vec<RfqSummary>,
    pub has_next: bool,
    pub requests: Vec<PurchaseOrderSummary>,
    pub suppliers: Vec<PurchaseSupplier>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct RfqSummary {
    pub id: Uuid,
    pub number: String,
    pub receipt: String,
    pub title: String,
    pub organization: String,
    pub status: String,
    pub suppliers: i32,
    pub quotes: i32,
    #[schema(format = DateTime)]
    pub created_at: String,
    #[schema(required = true)]
    pub order_number: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct RfqDetail {
    pub id: Uuid,
    pub number: String,
    pub status: String,
    pub row_version: i32,
    pub receipt: String,
    pub title: String,
    pub organization: String,
    #[schema(format = DateTime)]
    pub created_at: String,
    #[schema(format = Date)]
    pub today: String,
    #[schema(required = true)]
    pub lowest_total: Option<String>,
    pub lines: Vec<RfqDetailLine>,
    pub suppliers: Vec<RfqSupplier>,
    pub quotes: Vec<RfqQuote>,
    #[schema(required = true)]
    pub selected_quote_id: Option<Uuid>,
    #[schema(required = true)]
    pub selection_reason: Option<String>,
    #[schema(required = true)]
    pub order: Option<RfqOrder>,
}
#[derive(Serialize, ToSchema)]
pub(super) struct RfqOrder {
    pub id: Uuid,
    pub number: String,
}
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct RfqDetailLine {
    pub source_line_id: String,
    pub code: String,
    pub name: String,
    pub unit: String,
    pub quantity: i32,
    pub lowest_quote_ids: Vec<String>,
}
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct RfqSupplier {
    pub id: Uuid,
    pub code: String,
    pub name: String,
    #[schema(required = true)]
    pub quote_id: Option<Uuid>,
}
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct RfqQuote {
    pub id: Uuid,
    pub supplier_id: Uuid,
    pub supplier: String,
    #[schema(format = Date)]
    pub valid_until: String,
    pub expired: bool,
    pub lowest: bool,
    pub total: String,
    pub lead_time_days: i32,
    #[schema(format = DateTime)]
    pub recorded_at: String,
    pub lines: Vec<RfqPricedLine>,
}
#[derive(Serialize, ToSchema)]
pub(super) struct RfqPricedLine {
    #[serde(flatten)]
    pub line: RfqQuoteLine,
    pub amount: String,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::command;
    #[test]
    fn rfq_hashes_match_ts_call_sites() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/purchasing.json"
        ))
        .unwrap();
        for (op, count) in [
            ("purchase.rfq.create", 3),
            ("purchase.rfq.quote", 2),
            ("purchase.rfq.select", 2),
            ("purchase.rfq.order", 1),
        ] {
            let cases = vectors["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|g| g["operation"] == op)
                .unwrap()["cases"]
                .as_array()
                .unwrap();
            assert_eq!(cases.len(), count);
            for case in cases {
                let body = &case["body"];
                let payload = if op == "purchase.rfq.create" {
                    RfqCreate::parse(body).unwrap().hash_input()
                } else {
                    let cmd = RfqCommand::parse(body).unwrap();
                    assert_eq!(cmd.metadata().0, op);
                    cmd.hash_input(case["ctx"]["id"].as_str().unwrap())
                };
                assert_eq!(command::stringify(&payload), case["serialized"]);
                assert_eq!(command::digest(&payload), case["sha256"]);
            }
        }
    }
    #[test]
    fn enforces_unique_suppliers_and_quote_bounds() {
        let id = "11111111-1111-4111-8111-111111111111";
        assert!(
            RfqCreate::parse(&json!({"requestId":id,"approvalId":id,"supplierIds":[id,id]}))
                .is_err()
        );
        let mut input = json!({"action":"quote","requestId":id,"rowVersion":1,"supplierId":id,"validUntil":"2026-12-31",
            "lines":[{"sourceLineId":id,"unitPrice":"100","leadTimeDays":7}]});
        assert!(RfqCommand::parse(&input).is_ok());
        for (key, value) in [
            ("unitPrice", json!("0")),
            ("unitPrice", json!("10.5")),
            ("leadTimeDays", json!(366)),
            ("leadTimeDays", json!(-1)),
        ] {
            let mut bad = input.clone();
            bad["lines"][0][key] = value;
            assert!(RfqCommand::parse(&bad).is_err())
        }
        input["validUntil"] = json!("0000-01-01");
        assert!(RfqCommand::parse(&input).is_err());
    }
}
