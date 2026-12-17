//! `packages/contracts/sales.ts`, `sales-return.ts`의 입력 계약.
//! 문자열 UUID는 요청 원문을 그대로 보존해 멱등 해시가 TS와 같게 한다.
use std::collections::HashSet;

use ax_kernel::{
    ApiProblem,
    http::search_params,
    validate::{Fields, expect_object, is_uuid, js_number, optional, received, validation_problem},
};
use ax_ops::manufacturing::{LotAllocation, allocation, list};
use serde_json::{Map, Value, json};

/// 납품 출고의 LOT 배분. `ax_ops::manufacturing::LotAllocation`과 같은 타입.
pub(crate) type DeliveryLot = LotAllocation;

#[derive(Debug, Clone)]
pub(crate) struct QuoteLine {
    pub item_id: String,
    pub quantity: String,
    pub unit_price: String,
}

#[derive(Debug, Clone)]
pub(crate) struct FulfillLine {
    pub item_id: String,
    pub quantity: String,
}

#[derive(Debug, Clone)]
pub(crate) struct ReturnLine {
    pub item_id: String,
    pub quantity: String,
    pub invoice_id: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct ReturnLot {
    pub item_id: String,
    pub warehouse_id: String,
    pub quantity: String,
    pub lot_id: String,
}

#[derive(Debug, Clone)]
pub(crate) struct SalesReturnCommand {
    pub request_id: String,
    pub source_id: String,
    pub org_id: String,
    pub warehouse_id: String,
    pub reason: String,
    pub lines: Vec<ReturnLine>,
    pub lot_allocations: Option<Vec<ReturnLot>>,
}

#[derive(Debug, Clone)]
pub(crate) enum SalesAction {
    Customer {
        code: String,
        name: String,
    },
    Opportunity {
        customer_id: String,
        owner_id: String,
        title: String,
    },
    OpportunityUpdate {
        source_id: String,
        owner_id: String,
        row_version: i64,
        stage: &'static str,
        loss_reason: String,
    },
    Quotation {
        source_id: String,
        lines: Vec<QuoteLine>,
    },
    Order {
        source_id: String,
    },
    Delivery {
        source_id: String,
        warehouse_id: String,
        lot_allocations: Option<Vec<DeliveryLot>>,
        lines: Option<Vec<FulfillLine>>,
    },
    Invoice {
        source_id: String,
        lines: Option<Vec<FulfillLine>>,
    },
    Return(SalesReturnCommand),
}

#[derive(Debug, Clone)]
pub(crate) struct SalesCommand {
    pub request_id: String,
    pub org_id: String,
    pub action: SalesAction,
}

// ---- 헬퍼 함수 ----

/// `z.string().trim().min(1).max(24).transform(toUpperCase).pipe(z.string().regex(...))`
fn sales_code(f: &mut Fields<'_>) -> Option<String> {
    let trimmed = f.trimmed("code", 1, 24)?;
    let upper = trimmed.to_ascii_uppercase();
    let bytes = upper.as_bytes();
    let valid = !bytes.is_empty()
        && matches!(bytes[0], b'A'..=b'Z' | b'0'..=b'9')
        && bytes[1..]
            .iter()
            .all(|b| matches!(b, b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'-'));
    if !valid {
        f.fail(
            "code",
            "Invalid string: must match pattern /^[A-Z0-9][A-Z0-9_-]*$/",
        );
        return None;
    }
    Some(upper)
}

/// `/^[1-9]\d{0,5}$/`
fn is_quantity(v: &str) -> bool {
    let b = v.as_bytes();
    !b.is_empty()
        && b.len() <= 6
        && matches!(b[0], b'1'..=b'9')
        && b[1..].iter().all(|x| x.is_ascii_digit())
}

/// `/^[1-9]\d{0,8}$/`
fn is_money(v: &str) -> bool {
    let b = v.as_bytes();
    !b.is_empty()
        && b.len() <= 9
        && matches!(b[0], b'1'..=b'9')
        && b[1..].iter().all(|x| x.is_ascii_digit())
}

/// `/^\d{1,18}(\.\d{1,6})?$/`
fn is_lot_qty_pattern(v: &str) -> bool {
    let (whole, frac) = match v.split_once('.') {
        Some((w, fr)) => (w, Some(fr)),
        None => (v, None),
    };
    if whole.is_empty() || whole.len() > 18 || !whole.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if let Some(fr) = frac
        && (fr.is_empty() || fr.len() > 6 || !fr.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    true
}

/// LOT 수량: `/^\d{1,18}(\.\d{1,6})?$/` + Number > 0
fn lot_quantity(h: &mut Fields<'_>) -> Option<String> {
    let val = h.pattern(
        "quantity",
        is_lot_qty_pattern,
        "/^\\d{1,18}(\\.\\d{1,6})?$/",
    )?;
    if js_number(&val) <= 0.0 {
        h.fail("quantity", "Invalid input");
        return None;
    }
    Some(val)
}

/// `z.strictObject({ itemId, quantity, unitPrice })`(quotation - z.object라 strict 없음)
fn quote_line<'a>(h: &mut Fields<'a>, _obj: &'a Map<String, Value>) -> Option<QuoteLine> {
    let item_id = h.uuid("itemId");
    let quantity = h.pattern("quantity", is_quantity, "/^[1-9]\\d{0,5}$/");
    let unit_price = h.pattern("unitPrice", is_money, "/^[1-9]\\d{0,8}$/");
    // z.object (not strictObject): 추가 키 무시
    Some(QuoteLine {
        item_id: item_id?,
        quantity: quantity?,
        unit_price: unit_price?,
    })
}

/// `z.strictObject({ itemId, quantity })`
fn fulfill_line<'a>(h: &mut Fields<'a>, _obj: &'a Map<String, Value>) -> Option<FulfillLine> {
    let item_id = h.uuid("itemId");
    let quantity = h.pattern("quantity", is_quantity, "/^[1-9]\\d{0,5}$/");
    h.strict(&["itemId", "quantity"]);
    Some(FulfillLine {
        item_id: item_id?,
        quantity: quantity?,
    })
}

/// `z.strictObject({ itemId, quantity, invoiceId: id.nullable() })`
fn return_line<'a>(h: &mut Fields<'a>, obj: &'a Map<String, Value>) -> Option<ReturnLine> {
    let item_id = h.uuid("itemId");
    let quantity = h.pattern("quantity", is_quantity, "/^[1-9]\\d{0,5}$/");
    let invoice_id = match obj.get("invoiceId") {
        None => {
            h.abort(
                "invoiceId",
                "Invalid input: expected string, received undefined",
            );
            None
        }
        Some(Value::Null) => Some(None::<String>),
        Some(Value::String(s)) => {
            if is_uuid(s) {
                Some(Some(s.to_owned()))
            } else {
                h.fail("invoiceId", "Invalid UUID");
                None
            }
        }
        Some(other) => {
            h.abort(
                "invoiceId",
                format!(
                    "Invalid input: expected string, received {}",
                    received(Some(other))
                ),
            );
            None
        }
    };
    h.strict(&["itemId", "quantity", "invoiceId"]);
    Some(ReturnLine {
        item_id: item_id?,
        quantity: quantity?,
        invoice_id: invoice_id?,
    })
}

/// `z.strictObject({ itemId, warehouseId, direction: z.literal("IN"), quantity, lotId })`
fn return_lot<'a>(h: &mut Fields<'a>, obj: &'a Map<String, Value>) -> Option<ReturnLot> {
    let item_id = h.uuid("itemId");
    let warehouse_id = h.uuid("warehouseId");
    let direction_ok = match obj.get("direction") {
        Some(Value::String(s)) if s == "IN" => true,
        _ => {
            h.abort("direction", "Invalid input: expected \"IN\"");
            false
        }
    };
    let quantity = lot_quantity(h);
    let lot_id = h.uuid("lotId");
    h.strict(&["itemId", "warehouseId", "direction", "quantity", "lotId"]);
    if !direction_ok {
        return None;
    }
    Some(ReturnLot {
        item_id: item_id?,
        warehouse_id: warehouse_id?,
        quantity: quantity?,
        lot_id: lot_id?,
    })
}

const DISCRIMINATOR: &str = "Invalid discriminator value. Expected 'customer' | 'opportunity' | 'opportunity.update' | 'quotation' | 'order' | 'delivery' | 'invoice' | 'return'";

impl SalesCommand {
    /// `salesCommand.parse(body)`. 실패는 Zod와 같은 422 VALIDATION(details, issues)이다.
    pub fn parse(raw: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(raw)?;
        let mut f = Fields::new(obj);

        let action_str = obj.get("action").and_then(Value::as_str);
        if !matches!(
            action_str,
            Some(
                "customer"
                    | "opportunity"
                    | "opportunity.update"
                    | "quotation"
                    | "order"
                    | "delivery"
                    | "invoice"
                    | "return"
            )
        ) {
            return Err(validation_problem([(
                vec![Value::from("action")],
                DISCRIMINATOR.to_owned(),
            )]));
        }

        let request_id = f.uuid("requestId");
        let org_id = f.uuid("orgId");

        let action = match action_str {
            Some("customer") => {
                let code = sales_code(&mut f);
                let name = f.trimmed("name", 1, 120);
                f.finish(|| {
                    Some(SalesAction::Customer {
                        code: code?,
                        name: name?,
                    })
                })?
            }
            Some("opportunity") => {
                let customer_id = f.uuid("customerId");
                let owner_id = f.uuid("ownerId");
                let title = f.trimmed("title", 1, 120);
                f.finish(|| {
                    Some(SalesAction::Opportunity {
                        customer_id: customer_id?,
                        owner_id: owner_id?,
                        title: title?,
                    })
                })?
            }
            Some("opportunity.update") => {
                let source_id = f.uuid("sourceId");
                let owner_id = f.uuid("ownerId");
                let row_version = f.int("rowVersion", 1., None);
                let stage = f.one_of("stage", &["OPEN", "LOST"]);
                let loss_reason = if obj.contains_key("lossReason") {
                    f.trimmed("lossReason", 0, 250)
                } else {
                    Some(String::new())
                };
                // refine: stage=LOST → Boolean(lossReason), else → !lossReason
                if !f.aborted() {
                    let valid = match stage {
                        Some("LOST") => loss_reason.as_deref().is_some_and(|r| !r.is_empty()),
                        Some("OPEN") => loss_reason.as_deref().is_some_and(str::is_empty),
                        _ => true,
                    };
                    if !valid {
                        f.fail_path(vec![], "Invalid input");
                    }
                }
                f.finish(|| {
                    Some(SalesAction::OpportunityUpdate {
                        source_id: source_id?,
                        owner_id: owner_id?,
                        row_version: row_version?,
                        stage: stage?,
                        loss_reason: loss_reason?,
                    })
                })?
            }
            Some("quotation") => {
                let source_id = f.uuid("sourceId");
                let lines = list(&mut f, "lines", 1, 20, quote_line);
                // dup by itemId
                if let Some(Value::Array(raw_lines)) = obj.get("lines") {
                    let mut seen = HashSet::<&str>::new();
                    if raw_lines.iter().any(|r| {
                        r.get("itemId")
                            .and_then(Value::as_str)
                            .is_some_and(|id| !seen.insert(id))
                    }) {
                        f.fail("lines", "Invalid input");
                    }
                }
                f.finish(|| {
                    Some(SalesAction::Quotation {
                        source_id: source_id?,
                        lines: lines?,
                    })
                })?
            }
            Some("order") => {
                let source_id = f.uuid("sourceId");
                f.finish(|| {
                    Some(SalesAction::Order {
                        source_id: source_id?,
                    })
                })?
            }
            Some("delivery") => {
                let source_id = f.uuid("sourceId");
                let warehouse_id = f.uuid("warehouseId");
                let lot_allocations = optional(obj.contains_key("lotAllocations"), || {
                    list(&mut f, "lotAllocations", 0, 300, allocation)
                });
                let lines = optional(obj.contains_key("lines"), || {
                    list(&mut f, "lines", 1, 20, fulfill_line)
                });
                // dup by itemId on lines
                if let Some(Value::Array(raw_lines)) = obj.get("lines") {
                    let mut seen = HashSet::<&str>::new();
                    if raw_lines.iter().any(|r| {
                        r.get("itemId")
                            .and_then(Value::as_str)
                            .is_some_and(|id| !seen.insert(id))
                    }) {
                        f.fail("lines", "Invalid input");
                    }
                }
                f.finish(|| {
                    Some(SalesAction::Delivery {
                        source_id: source_id?,
                        warehouse_id: warehouse_id?,
                        lot_allocations: lot_allocations?,
                        lines: lines?,
                    })
                })?
            }
            Some("invoice") => {
                let source_id = f.uuid("sourceId");
                let lines = optional(obj.contains_key("lines"), || {
                    list(&mut f, "lines", 1, 20, fulfill_line)
                });
                // dup by itemId on lines
                if let Some(Value::Array(raw_lines)) = obj.get("lines") {
                    let mut seen = HashSet::<&str>::new();
                    if raw_lines.iter().any(|r| {
                        r.get("itemId")
                            .and_then(Value::as_str)
                            .is_some_and(|id| !seen.insert(id))
                    }) {
                        f.fail("lines", "Invalid input");
                    }
                }
                f.finish(|| {
                    Some(SalesAction::Invoice {
                        source_id: source_id?,
                        lines: lines?,
                    })
                })?
            }
            Some("return") => {
                let req_id = request_id.clone();
                let org_id_copy = org_id.clone();
                let source_id = f.uuid("sourceId");
                let warehouse_id = f.uuid("warehouseId");
                let reason = f.trimmed("reason", 1, 200);
                let lines = list(&mut f, "lines", 1, 40, return_line);
                let lot_allocations = optional(obj.contains_key("lotAllocations"), || {
                    list(&mut f, "lotAllocations", 0, 300, return_lot)
                });
                // dup by (itemId, invoiceId ?? "")
                if let Some(Value::Array(raw_lines)) = obj.get("lines") {
                    let mut seen = HashSet::<(&str, &str)>::new();
                    if raw_lines.iter().any(|r| {
                        let item = r.get("itemId").and_then(Value::as_str).unwrap_or("");
                        let invoice = match r.get("invoiceId") {
                            Some(Value::String(s)) => s.as_str(),
                            _ => "",
                        };
                        !seen.insert((item, invoice))
                    }) {
                        f.fail("lines", "Invalid input");
                    }
                }
                f.finish(|| {
                    Some(SalesAction::Return(SalesReturnCommand {
                        request_id: req_id?,
                        source_id: source_id?,
                        org_id: org_id_copy?,
                        warehouse_id: warehouse_id?,
                        reason: reason?,
                        lines: lines?,
                        lot_allocations: lot_allocations?,
                    }))
                })?
            }
            _ => unreachable!(),
        };

        Ok(SalesCommand {
            request_id: request_id.ok_or_else(ApiProblem::internal)?,
            org_id: org_id.ok_or_else(ApiProblem::internal)?,
            action,
        })
    }

    /// Zod 출력 객체와 같은 키 순서의 JSON. `command::digest`가 TS와 같은 해시를 만든다.
    pub fn hash_input(&self) -> Value {
        match &self.action {
            SalesAction::Customer { code, name } => json!({
                "action": "customer",
                "requestId": self.request_id,
                "orgId": self.org_id,
                "code": code,
                "name": name,
            }),
            SalesAction::Opportunity {
                customer_id,
                owner_id,
                title,
            } => json!({
                "action": "opportunity",
                "requestId": self.request_id,
                "orgId": self.org_id,
                "customerId": customer_id,
                "ownerId": owner_id,
                "title": title,
            }),
            SalesAction::OpportunityUpdate {
                source_id,
                owner_id,
                row_version,
                stage,
                loss_reason,
            } => json!({
                "action": "opportunity.update",
                "requestId": self.request_id,
                "sourceId": source_id,
                "orgId": self.org_id,
                "ownerId": owner_id,
                "rowVersion": row_version,
                "stage": stage,
                "lossReason": loss_reason,
            }),
            SalesAction::Quotation { source_id, lines } => {
                let lines_v: Vec<Value> = lines
                    .iter()
                    .map(|l| json!({"itemId": l.item_id, "quantity": l.quantity, "unitPrice": l.unit_price}))
                    .collect();
                json!({
                    "action": "quotation",
                    "requestId": self.request_id,
                    "sourceId": source_id,
                    "orgId": self.org_id,
                    "lines": lines_v,
                })
            }
            SalesAction::Order { source_id } => json!({
                "action": "order",
                "requestId": self.request_id,
                "sourceId": source_id,
                "orgId": self.org_id,
            }),
            SalesAction::Delivery {
                source_id,
                warehouse_id,
                lot_allocations,
                lines,
            } => {
                let mut map = Map::new();
                map.insert("action".into(), json!("delivery"));
                map.insert("requestId".into(), json!(self.request_id));
                map.insert("sourceId".into(), json!(source_id));
                map.insert("orgId".into(), json!(self.org_id));
                map.insert("warehouseId".into(), json!(warehouse_id));
                if let Some(lots) = lot_allocations {
                    map.insert("lotAllocations".into(), json!(lots));
                }
                if let Some(ls) = lines {
                    let v: Vec<Value> = ls
                        .iter()
                        .map(|l| json!({"itemId": l.item_id, "quantity": l.quantity}))
                        .collect();
                    map.insert("lines".into(), Value::Array(v));
                }
                Value::Object(map)
            }
            SalesAction::Invoice { source_id, lines } => {
                let mut map = Map::new();
                map.insert("action".into(), json!("invoice"));
                map.insert("requestId".into(), json!(self.request_id));
                map.insert("sourceId".into(), json!(source_id));
                map.insert("orgId".into(), json!(self.org_id));
                if let Some(ls) = lines {
                    let v: Vec<Value> = ls
                        .iter()
                        .map(|l| json!({"itemId": l.item_id, "quantity": l.quantity}))
                        .collect();
                    map.insert("lines".into(), Value::Array(v));
                }
                Value::Object(map)
            }
            SalesAction::Return(cmd) => {
                let lines_v: Vec<Value> = cmd
                    .lines
                    .iter()
                    .map(|l| {
                        json!({
                            "itemId": l.item_id,
                            "quantity": l.quantity,
                            "invoiceId": l.invoice_id,
                        })
                    })
                    .collect();
                let mut map = Map::new();
                map.insert("action".into(), json!("return"));
                map.insert("requestId".into(), json!(cmd.request_id));
                map.insert("sourceId".into(), json!(cmd.source_id));
                map.insert("orgId".into(), json!(cmd.org_id));
                map.insert("warehouseId".into(), json!(cmd.warehouse_id));
                map.insert("reason".into(), json!(cmd.reason));
                map.insert("lines".into(), Value::Array(lines_v));
                if let Some(lots) = &cmd.lot_allocations {
                    let v: Vec<Value> = lots
                        .iter()
                        .map(|l| {
                            json!({
                                "itemId": l.item_id,
                                "warehouseId": l.warehouse_id,
                                "direction": "IN",
                                "quantity": l.quantity,
                                "lotId": l.lot_id,
                            })
                        })
                        .collect();
                    map.insert("lotAllocations".into(), Value::Array(v));
                }
                Value::Object(map)
            }
        }
    }

    /// `customer`, `opportunity.update`처럼 TS `input.action` 값.
    pub fn name(&self) -> &'static str {
        match &self.action {
            SalesAction::Customer { .. } => "customer",
            SalesAction::Opportunity { .. } => "opportunity",
            SalesAction::OpportunityUpdate { .. } => "opportunity.update",
            SalesAction::Quotation { .. } => "quotation",
            SalesAction::Order { .. } => "order",
            SalesAction::Delivery { .. } => "delivery",
            SalesAction::Invoice { .. } => "invoice",
            SalesAction::Return(_) => "return",
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct SalesQuery {
    pub org_id: Option<String>,
    pub page: i64,
    /// `ALL`, `OPEN`, `LOST`, `QUOTED`
    pub opportunity: Option<&'static str>,
}

impl SalesQuery {
    /// `salesQuery.parse(Object.fromEntries(searchParams))`.
    pub fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let obj = search_params(query);
        let mut f = Fields::new(&obj);

        let org_id = f.optional_uuid("orgId");

        let page = if let Some(Value::String(s)) = obj.get("page") {
            let n = js_number(s);
            f.checked_int("page", n, 1., Some(10_000.))
        } else {
            Some(1i64)
        };

        let opportunity = optional(obj.contains_key("opportunity"), || {
            f.one_of("opportunity", &["ALL", "OPEN", "LOST", "QUOTED"])
        });

        f.finish(|| {
            Some(SalesQuery {
                org_id: org_id?,
                page: page?,
                opportunity: opportunity?,
            })
        })
    }
}

/// `GET /api/sales/returns`의 `z.object({ orgId: z.uuid(), deliveryId: z.uuid() })`.
#[derive(Debug, Clone)]
pub(crate) struct ReturnQuery {
    pub org_id: String,
    pub delivery_id: String,
}

impl ReturnQuery {
    pub fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let obj = search_params(query);
        let mut f = Fields::new(&obj);
        let org_id = f.uuid("orgId");
        let delivery_id = f.uuid("deliveryId");
        f.finish(|| {
            Some(ReturnQuery {
                org_id: org_id?,
                delivery_id: delivery_id?,
            })
        })
    }
}
