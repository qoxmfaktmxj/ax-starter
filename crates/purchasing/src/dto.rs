//! 구매 계약. 서명에는 검증된 UUID 원문과 Zod 필드 순서를 사용한다.
use ax_kernel::{
    ApiProblem,
    validate::{Fields, expect_object, not_object, optional, validation_problem},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DraftLine {
    #[schema(format = Uuid)]
    pub id: String,
    #[schema(format = Uuid,required = true)]
    pub item_id: Option<String>,
    #[schema(minimum = 1, maximum = 2147483647, required = true)]
    pub quantity: Option<i32>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PurchaseDraftCreate {
    #[schema(format = Uuid)]
    request_id: String,
    #[schema(max_items = 100)]
    lines: Vec<DraftLine>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PurchaseDraftUpdate {
    #[schema(format = Uuid)]
    request_id: String,
    #[schema(max_items = 100)]
    lines: Vec<DraftLine>,
    #[schema(format = Uuid)]
    pub id: String,
    #[schema(minimum = 1)]
    pub row_version: i64,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(untagged)]
pub(crate) enum PurchaseSave {
    Create(PurchaseDraftCreate),
    Update(PurchaseDraftUpdate),
}

pub(crate) fn quantity(f: &mut Fields<'_>) -> Option<i32> {
    f.positive("quantity", Some(f64::from(i32::MAX)))
        .and_then(|n| i32::try_from(n).ok())
}

// 품목별 오류 경로를 lines, 행 인덱스, 필드로 유지한다.
pub(crate) fn lines<T>(
    fields: &mut Fields<'_>,
    min: usize,
    read: impl Fn(&mut Fields<'_>, &Value) -> Option<T>,
) -> Option<Vec<T>> {
    let list = fields.array("lines", min, 100)?;
    let mut result = Vec::with_capacity(list.len());
    for (index, line) in list.iter().enumerate() {
        let path = [Value::from("lines"), Value::from(index)];
        let Some(obj) = line.as_object() else {
            fields.abort_path(path.to_vec(), not_object(Some(line)));
            continue;
        };
        let mut f = Fields::new(obj);
        if let Some(value) = read(&mut f, line) {
            result.push(value)
        }
        fields.nest(&path, f);
    }
    Some(result)
}

impl PurchaseSave {
    pub fn parse(value: &Value) -> Result<Self, ApiProblem> {
        let invalid = || validation_problem([(Vec::new(), "Invalid input".to_owned())]);
        let obj = value.as_object().ok_or_else(invalid)?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId");
        let lines = lines(&mut f, 0, |row, raw| {
            let id = row.uuid("id");
            let item_id = optional(raw.get("itemId") != Some(&Value::Null), || {
                row.uuid("itemId")
            });
            let qty = optional(raw.get("quantity") != Some(&Value::Null), || quantity(row));
            row.strict(&["id", "itemId", "quantity"]);
            Some(DraftLine {
                id: id?,
                item_id: item_id?,
                quantity: qty?,
            })
        });
        if f.aborted() {
            return Err(invalid());
        }
        let mut update = Fields::new(obj);
        let id = update.uuid("id");
        let row_version = update.positive("rowVersion", None);
        if update.aborted() {
            f.strict(&["requestId", "lines"]);
            return f.finish(|| {
                Some(Self::Create(PurchaseDraftCreate {
                    request_id: request_id?,
                    lines: lines?,
                }))
            });
        }
        update.strict(&["requestId", "lines", "id", "rowVersion"]);
        if f.failed() || update.failed() {
            return Err(invalid());
        }
        update.finish(|| {
            Some(Self::Update(PurchaseDraftUpdate {
                request_id: request_id?,
                lines: lines?,
                id: id?,
                row_version: row_version?,
            }))
        })
    }
    pub fn request_id(&self) -> &str {
        match self {
            Self::Create(c) => &c.request_id,
            Self::Update(c) => &c.request_id,
        }
    }
    pub fn lines(&self) -> &[DraftLine] {
        match self {
            Self::Create(c) => &c.lines,
            Self::Update(c) => &c.lines,
        }
    }
    pub fn hash_input(&self) -> Value {
        json!(self)
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OrderLineInput {
    #[schema(format = Uuid)]
    pub source_line_id: String,
    #[schema(minimum = 1, maximum = 2147483647)]
    pub quantity: i32,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OrderCommand {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub supplier_id: String,
    #[schema(min_items = 1, max_items = 100)]
    pub lines: Vec<OrderLineInput>,
}

impl OrderCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let mut f = Fields::new(expect_object(body)?);
        let request_id = f.uuid("requestId");
        let supplier_id = f.uuid("supplierId");
        let lines = lines(&mut f, 1, |row, _| {
            let source_line_id = row.uuid("sourceLineId");
            let quantity = quantity(row);
            row.strict(&["sourceLineId", "quantity"]);
            Some(OrderLineInput {
                source_line_id: source_line_id?,
                quantity: quantity?,
            })
        });
        f.strict(&["requestId", "supplierId", "lines"]);
        f.finish(|| {
            let mut lines = lines?;
            // UUID localeCompare는 16진 숫자를 먼저 비교하고 동일한 값이면 소문자가 먼저다.
            lines.sort_by(|a, b| {
                a.source_line_id
                    .bytes()
                    .map(|c| c.to_ascii_lowercase())
                    .cmp(b.source_line_id.bytes().map(|c| c.to_ascii_lowercase()))
                    .then_with(|| b.source_line_id.cmp(&a.source_line_id))
            });
            Some(Self {
                request_id: request_id?,
                supplier_id: supplier_id?,
                lines,
            })
        })
    }
    pub fn hash_input(&self, id: &str) -> Value {
        json!({"id":id,"supplierId":self.supplier_id,"lines":self.lines})
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum FulfillmentCommand {
    #[serde(rename_all = "camelCase")]
    Confirm {
        #[schema(format = Uuid)]
        order_id: String,
        #[schema(format = Uuid)]
        request_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Receive {
        #[schema(format = Uuid)]
        order_id: String,
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        source_line_id: String,
        #[schema(minimum = 1, maximum = 2147483647)]
        quantity: i32,
        #[schema(min_length = 1, max_length = 80)]
        location: String,
    },
}

impl FulfillmentCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let mut f = Fields::new(expect_object(body)?);
        let order_id = f.uuid("orderId");
        let request_id = f.uuid("requestId");
        match body["action"].as_str() {
            Some("confirm") => {
                f.strict(&["action", "orderId", "requestId"]);
                f.finish(|| {
                    Some(Self::Confirm {
                        order_id: order_id?,
                        request_id: request_id?,
                    })
                })
            }
            Some("receive") => {
                let source_line_id = f.uuid("sourceLineId");
                let quantity = quantity(&mut f);
                let location = f.trimmed("location", 1, 80);
                f.strict(&[
                    "action",
                    "orderId",
                    "requestId",
                    "sourceLineId",
                    "quantity",
                    "location",
                ]);
                f.finish(|| {
                    Some(Self::Receive {
                        order_id: order_id?,
                        request_id: request_id?,
                        source_line_id: source_line_id?,
                        quantity: quantity?,
                        location: location?,
                    })
                })
            }
            _ => Err(validation_problem([(
                vec![Value::from("action")],
                "Invalid discriminator value. Expected 'confirm' | 'receive'".to_owned(),
            )])),
        }
    }
    pub fn metadata(&self) -> (&'static str, &str, &str, &'static [&'static str]) {
        match self {
            Self::Confirm {
                order_id,
                request_id,
            } => (
                "purchase.order.confirm",
                order_id,
                request_id,
                &["confirmedAt"],
            ),
            Self::Receive {
                order_id,
                request_id,
                ..
            } => (
                "purchase.receipt.create",
                order_id,
                request_id,
                &["quantity", "location"],
            ),
        }
    }
    pub fn hash_input(&self, id: &str) -> Value {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Payload<'a> {
            approval_id: &'a str,
            #[serde(flatten)]
            input: &'a FulfillmentCommand,
        }
        json!(Payload {
            approval_id: id,
            input: self
        })
    }
}

#[derive(Serialize, ToSchema)]
pub(crate) struct PurchaseItem {
    pub id: Uuid,
    pub code: String,
    pub name: String,
    pub unit: String,
}
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PurchaseDraft {
    pub id: Uuid,
    pub lines: Vec<DraftLine>,
    pub row_version: i32,
}

#[derive(Serialize, ToSchema)]
pub(crate) struct PurchaseWorkspace {
    pub items: Vec<PurchaseItem>,
    pub drafts: Vec<PurchaseDraft>,
}

#[derive(Serialize, ToSchema)]
pub(crate) struct PurchaseReviewStep {
    pub label: String,
    pub name: String,
}

// 검토 토큰에서 sourceLineId 원문과 name, code 순서가 유지되어야 한다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PurchaseReviewLine {
    #[schema(format = Uuid)]
    pub source_line_id: String,
    pub id: Uuid,
    pub name: String,
    pub code: String,
    pub unit: String,
    pub quantity: i32,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PurchaseReview {
    pub steps: Vec<PurchaseReviewStep>,
    pub lines: Vec<PurchaseReviewLine>,
    pub row_version: i32,
    pub review_token: String,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_approval::education::SubmitCommand;
    use ax_kernel::command;

    #[test]
    fn hashes_match_ts_call_sites() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../kernel/tests/fixtures/command-vectors/purchasing.json"
        ))
        .unwrap();
        for (action, count) in [
            ("purchase.save", 8),
            ("purchase.submit", 1),
            ("purchase.order.create", 3),
            ("purchase.order.confirm", 1),
            ("purchase.receipt.create", 1),
        ] {
            let cases = vectors["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["operation"] == action)
                .unwrap()["cases"]
                .as_array()
                .unwrap();
            assert_eq!(cases.len(), count);
            for case in cases {
                let body = &case["body"];
                let id = || case["ctx"]["id"].as_str().unwrap();
                let input = match action {
                    "purchase.save" => PurchaseSave::parse(body).unwrap().hash_input(),
                    "purchase.submit" => SubmitCommand::parse(body).unwrap().hash_input(id()),
                    "purchase.order.create" => OrderCommand::parse(body).unwrap().hash_input(id()),
                    _ => {
                        let cmd = FulfillmentCommand::parse(body).unwrap();
                        assert_eq!(cmd.metadata().0, action);
                        cmd.hash_input(id())
                    }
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
    fn draft_union_and_order_indices_match_zod() {
        let id = "11111111-1111-4111-8111-111111111111";
        let mut body = json!({"requestId":id,"lines":[{"id":id,"itemId":null,"quantity":0}]});
        let issue = |raw: &Value| json!(PurchaseSave::parse(raw).unwrap_err())["issues"].clone();
        assert_eq!(issue(&body)[0]["path"], json!(["lines", 0, "quantity"]));
        body["lines"][0]["quantity"] = json!(1.5);
        assert_eq!(issue(&body), json!([{"path":[],"message":"Invalid input"}]));
        body["lines"][0]["quantity"] = Value::Null;
        body["id"] = json!(id);
        assert_eq!(issue(&body)[0]["message"], "Unrecognized key: \"id\"");
        let invalid = json!({"requestId":id,"supplierId":id,"lines":[null,{},{"quantity":0,"sourceLineId":"bad","x":1}]});
        let issues = OrderCommand::parse(&invalid).unwrap_err().issues.unwrap();
        assert_eq!(issues.len(), 6);
        assert_eq!(issues[5]["path"], json!(["lines", 2]));
    }
}
