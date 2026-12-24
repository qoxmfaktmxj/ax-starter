use super::{ReceiptValuation, quantity::matches_decimal};
use ax_kernel::{
    ApiProblem,
    http::search_param,
    validate::{
        Fields, expect_object, is_iso_date, js_number, js_trim, nested, not_object, optional,
        received, validation_problem,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ManufacturingMaterial)]
pub struct Material {
    #[schema(format=Uuid)]
    pub item_id: String,
    #[schema(pattern = r"^\d{1,12}(\.\d{1,6})?$")]
    pub quantity: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ManufacturingOperation)]
pub struct Operation {
    #[schema(format=Uuid)]
    pub work_center_id: String,
    #[schema(min_length = 1, max_length = 120)]
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct QualityCheck {
    #[schema(min_length = 1, max_length = 40)]
    pub code: String,
    #[schema(min_length = 1, max_length = 120)]
    pub name: String,
    #[serde(flatten)]
    pub kind: CheckKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(tag = "kind", rename_all = "UPPERCASE")]
#[schema(as = QualityCheckKind)]
pub enum CheckKind {
    Visual,
    Measured {
        #[schema(pattern = r"^-?\d{1,12}(\.\d{1,6})?$")]
        min: String,
        #[schema(pattern = r"^-?\d{1,12}(\.\d{1,6})?$")]
        max: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct InspectionReading {
    #[schema(min_length = 1, max_length = 40)]
    pub code: String,
    #[schema(min_length = 1, max_length = 30)]
    pub value: String,
    #[schema(max_length = 500)]
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LotMetadata {
    #[schema(min_length = 1, max_length = 60)]
    pub code: String,
    #[schema(format=Date)]
    pub manufactured_on: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable=false,format=Date)]
    pub expires_on: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LotAllocation {
    #[schema(format=Uuid)]
    pub item_id: String,
    #[schema(format=Uuid)]
    pub warehouse_id: String,
    #[schema(pattern = "^(IN|OUT)$")]
    pub direction: String,
    #[schema(pattern = r"^\d{1,18}(\.\d{1,6})?$")]
    pub quantity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable=false,format=Uuid)]
    pub lot_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub new_lot: Option<LotMetadata>,
}

pub(super) struct Query {
    pub org_id: Option<String>,
    pub page: i64,
}

impl Query {
    pub fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let mut obj = Map::new();
        for key in ["orgId", "page"] {
            if let Some(v) = search_param(query, key) {
                obj.insert(key.to_owned(), Value::from(v));
            }
        }
        let mut f = Fields::new(&obj);
        let org_id = f.optional_uuid("orgId");
        let page = if let Some(s) = obj.get("page").and_then(Value::as_str) {
            f.checked_int("page", js_number(s), 1., Some(100_000.))
        } else {
            Some(1)
        };
        f.finish(|| {
            Some(Self {
                org_id: org_id?,
                page: page?,
            })
        })
    }
}

fn optional_bool(f: &mut Fields<'_>, obj: &Map<String, Value>, key: &str) -> Option<bool> {
    match obj.get(key) {
        None => None,
        Some(Value::Bool(v)) => Some(*v),
        value => {
            f.abort(
                key,
                format!(
                    "Invalid input: expected boolean, received {}",
                    received(value)
                ),
            );
            None
        }
    }
}

fn decimal(
    f: &mut Fields<'_>,
    key: &str,
    limit: usize,
    signed: bool,
    pattern: &str,
) -> Option<String> {
    let text = js_trim(f.string(key)?);
    if !matches_decimal(text, limit, signed) {
        f.fail(key, format!("Invalid string: must match pattern {pattern}"));
    }
    Some(text.to_owned())
}

pub fn quantity(f: &mut Fields<'_>, lot: bool) -> Option<String> {
    let (max, pattern) = if lot {
        (18, r"/^\d{1,18}(\.\d{1,6})?$/")
    } else {
        (12, r"/^\d{1,12}(\.\d{1,6})?$/")
    };
    let text = decimal(f, "quantity", max, false, pattern)?;
    let n = js_number(&text);
    if n.is_nan() || n <= 0. {
        f.fail("quantity", "Invalid input");
    }
    Some(text)
}

fn lot_date(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let date = f.string(key)?;
    if !is_iso_date(date) {
        f.fail(key, "Invalid ISO date");
    }
    if date.starts_with("0000-") {
        f.fail(key, "Invalid input");
    }
    Some(date.to_owned())
}

pub(super) fn metadata(f: &mut Fields<'_>, obj: &Map<String, Value>) -> Option<LotMetadata> {
    let code = f.trimmed("code", 1, 60);
    let manufactured_on = lot_date(f, "manufacturedOn");
    let expires_on = if obj.contains_key("expiresOn") {
        lot_date(f, "expiresOn")
    } else {
        None
    };
    if !f.aborted()
        && let (Some(start), Some(end)) = (&manufactured_on, &expires_on)
        && !end.is_empty()
        && start.encode_utf16().cmp(end.encode_utf16()).is_gt()
    {
        f.fail_path(vec![], "유효기한은 제조일 이후여야 합니다.");
    }
    Some(LotMetadata {
        code: code?,
        manufactured_on: manufactured_on?,
        expires_on,
    })
}

pub fn allocation<'a>(f: &mut Fields<'a>, obj: &'a Map<String, Value>) -> Option<LotAllocation> {
    let item_id = f.uuid("itemId");
    let warehouse_id = f.uuid("warehouseId");
    let direction = f.one_of("direction", &["IN", "OUT"]);
    let quantity = quantity(f, true);
    let lot_id = f.optional_uuid("lotId");
    let new_lot = if obj.contains_key("newLot") {
        nested(f, obj, "newLot", metadata)
    } else {
        None
    };
    let existing = obj
        .get("lotId")
        .and_then(Value::as_str)
        .is_some_and(|id| !id.is_empty());
    let new = obj.contains_key("newLot");
    if !f.aborted() && (existing == new || (direction != Some("IN") && new)) {
        f.fail_path(
            vec![],
            "유효한 기존 로트를 선택하거나 입고에 신규 로트를 등록하세요.",
        );
    }
    Some(LotAllocation {
        item_id: item_id?,
        warehouse_id: warehouse_id?,
        direction: direction?.into(),
        quantity: quantity?,
        lot_id: lot_id?,
        new_lot,
    })
}

fn receipt(f: &mut Fields<'_>, obj: &Map<String, Value>) -> Option<ReceiptValuation> {
    let unit_cost = decimal(f, "unitCost", 16, false, r"/^\d{1,16}(\.\d{1,6})?$/");
    let reference = f.trimmed("reference", 1, 200);
    let zero_cost = optional_bool(f, obj, "zeroCost");
    if !f.aborted()
        && unit_cost
            .as_deref()
            .is_some_and(|s| (js_number(s) == 0.) != (zero_cost == Some(true)))
    {
        f.fail_path(
            vec![],
            "단가는 0원 초과로 입력하거나 0원 취득 사유를 확인하세요.",
        );
    }
    Some(ReceiptValuation {
        unit_cost: unit_cost?,
        reference: reference?,
        zero_cost,
    })
}

fn check(f: &mut Fields<'_>, obj: &Map<String, Value>) -> Option<QualityCheck> {
    let kind = obj.get("kind").and_then(Value::as_str);
    if !matches!(kind, Some("VISUAL" | "MEASURED")) {
        f.abort(
            "kind",
            "Invalid discriminator value. Expected 'VISUAL' | 'MEASURED'",
        );
        return None;
    }
    let code = f.trimmed("code", 1, 40);
    let name = f.trimmed("name", 1, 120);
    let kind = if kind == Some("MEASURED") {
        let pattern = r"/^-?\d{1,12}(\.\d{1,6})?$/";
        let min = decimal(f, "min", 12, true, pattern);
        let max = decimal(f, "max", 12, true, pattern);
        CheckKind::Measured {
            min: min?,
            max: max?,
        }
    } else {
        CheckKind::Visual
    };
    Some(QualityCheck {
        code: code?,
        name: name?,
        kind,
    })
}

fn material(f: &mut Fields<'_>, _: &Map<String, Value>) -> Option<Material> {
    let item_id = f.uuid("itemId");
    let quantity = quantity(f, false);
    Some(Material {
        item_id: item_id?,
        quantity: quantity?,
    })
}

pub(super) fn reading(f: &mut Fields<'_>, _: &Map<String, Value>) -> Option<InspectionReading> {
    let code = f.trimmed("code", 1, 40);
    let value = f.trimmed("value", 1, 30);
    let note = f.trimmed("note", 0, 500);
    Some(InspectionReading {
        code: code?,
        value: value?,
        note: note?,
    })
}

fn operation(f: &mut Fields<'_>, _: &Map<String, Value>) -> Option<Operation> {
    let work_center_id = f.uuid("workCenterId");
    let name = f.trimmed("name", 1, 120);
    Some(Operation {
        work_center_id: work_center_id?,
        name: name?,
    })
}

pub fn list<'a, T>(
    f: &mut Fields<'a>,
    key: &str,
    min: usize,
    max: usize,
    read: impl Fn(&mut Fields<'a>, &'a Map<String, Value>) -> Option<T>,
) -> Option<Vec<T>> {
    let mut parsed = Vec::new();
    for (i, row) in f.array(key, min, max)?.iter().enumerate() {
        let prefix = [Value::from(key), Value::from(i)];
        let Some(obj) = row.as_object() else {
            f.abort_path(prefix.to_vec(), not_object(Some(row)));
            continue;
        };
        let mut line = Fields::new(obj);
        if let Some(entry) = read(&mut line, obj) {
            parsed.push(entry);
        }
        f.nest(&prefix, line);
    }
    Some(parsed)
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ManufacturingCommand {
    #[schema(format=Uuid)]
    pub org_id: String,
    #[schema(format=Uuid)]
    pub request_id: String,
    #[serde(flatten)]
    pub action: Action,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "camelCase")]
#[schema(as=ManufacturingAction)]
pub(super) enum Action {
    #[serde(rename_all = "camelCase")]
    Item {
        #[schema(min_length = 1, max_length = 40)]
        code: String,
        #[schema(min_length = 1, max_length = 120)]
        name: String,
        #[schema(min_length = 1, max_length = 20)]
        unit: String,
    },
    #[serde(rename_all = "camelCase")]
    Warehouse {
        #[schema(min_length = 1, max_length = 40)]
        code: String,
        #[schema(min_length = 1, max_length = 120)]
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false)]
        quarantine: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Movement {
        #[schema(pattern = "^(RECEIPT|ISSUE|TRANSFER)$")]
        kind: String,
        #[schema(format=Uuid)]
        item_id: String,
        #[schema(pattern = r"^\d{1,12}(\.\d{1,6})?$")]
        quantity: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable=false,format=Uuid)]
        source_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable=false,format=Uuid)]
        target_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false)]
        valuation: Option<ReceiptValuation>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false, max_items = 300)]
        lot_allocations: Option<Vec<LotAllocation>>,
    },
    #[serde(rename_all = "camelCase")]
    PurchaseReceipt {
        #[schema(format=Uuid)]
        receipt_id: String,
        #[schema(format=Uuid)]
        target_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false)]
        valuation: Option<ReceiptValuation>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false, max_items = 300)]
        lot_allocations: Option<Vec<LotAllocation>>,
    },
    #[serde(rename_all = "camelCase")]
    Bom {
        #[schema(min_length = 1, max_length = 40)]
        code: String,
        #[schema(format=Uuid)]
        product_id: String,
        #[schema(min_items = 1, max_items = 50)]
        materials: Vec<Material>,
    },
    #[serde(rename_all = "camelCase")]
    WorkOrder {
        #[schema(min_length = 1, max_length = 40)]
        code: String,
        #[schema(format=Uuid)]
        bom_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable=false,format=Uuid)]
        routing_id: Option<String>,
        #[schema(format=Uuid)]
        source_id: String,
        #[schema(format=Uuid)]
        target_id: String,
        #[schema(pattern = r"^\d{1,12}(\.\d{1,6})?$")]
        quantity: String,
    },
    #[serde(rename_all = "camelCase")]
    Production {
        #[schema(format=Uuid)]
        order_id: String,
        #[schema(pattern = r"^\d{1,12}(\.\d{1,6})?$")]
        quantity: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false, max_items = 300)]
        lot_allocations: Option<Vec<LotAllocation>>,
    },
    #[serde(rename_all = "camelCase")]
    QualityStandard {
        #[schema(min_length = 1, max_length = 40)]
        code: String,
        #[schema(format=Uuid)]
        item_id: String,
        #[schema(min_items = 1, max_items = 30)]
        checks: Vec<QualityCheck>,
    },
    #[serde(rename_all = "camelCase")]
    Inspection {
        #[schema(format=Uuid)]
        entry_id: String,
        #[schema(format=Uuid)]
        standard_id: String,
        #[schema(min_items = 1, max_items = 30)]
        readings: Vec<InspectionReading>,
    },
    #[serde(rename_all = "camelCase")]
    WorkCenter {
        #[schema(min_length = 1, max_length = 40)]
        code: String,
        #[schema(min_length = 1, max_length = 120)]
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    Routing {
        #[schema(min_length = 1, max_length = 40)]
        code: String,
        #[schema(format=Uuid)]
        bom_id: String,
        #[schema(min_items = 1, max_items = 30)]
        operations: Vec<Operation>,
    },
    #[serde(rename_all = "camelCase")]
    JobCard {
        #[schema(format=Uuid)]
        card_id: String,
        #[schema(pattern = "^(START|COMPLETE)$")]
        transition: String,
    },
}

const DISCRIMINATOR: &str = concat!(
    "Invalid discriminator value. Expected 'item' | 'warehouse' | 'movement' | 'purchaseReceipt' | ",
    "'bom' | 'workOrder' | 'production' | 'qualityStandard' | 'inspection' | 'workCenter' | 'routing' | 'jobCard'"
);

impl ManufacturingCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(body)?;
        let mut f = Fields::new(obj);
        let org_id = f.uuid("orgId");
        let request_id = f.uuid("requestId");
        let action = match body["action"].as_str() {
            Some("item") => {
                let code = f.trimmed("code", 1, 40);
                let name = f.trimmed("name", 1, 120);
                let unit = f.trimmed("unit", 1, 20);
                f.finish(|| {
                    Some(Action::Item {
                        code: code?,
                        name: name?,
                        unit: unit?,
                    })
                })?
            }
            Some("warehouse") => {
                let code = f.trimmed("code", 1, 40);
                let name = f.trimmed("name", 1, 120);
                let quarantine = optional_bool(&mut f, obj, "quarantine");
                f.finish(|| {
                    Some(Action::Warehouse {
                        code: code?,
                        name: name?,
                        quarantine,
                    })
                })?
            }
            Some("movement") => {
                let kind = f
                    .one_of("kind", &["RECEIPT", "ISSUE", "TRANSFER"])
                    .map(str::to_owned);
                let item_id = f.uuid("itemId");
                let quantity = quantity(&mut f, false);
                let source_id = f.optional_uuid("sourceId");
                let target_id = f.optional_uuid("targetId");
                let valuation = optional(obj.contains_key("valuation"), || {
                    nested(&mut f, obj, "valuation", receipt)
                });
                let lot_allocations = optional(obj.contains_key("lotAllocations"), || {
                    list(&mut f, "lotAllocations", 0, 300, allocation)
                });
                f.finish(|| {
                    Some(Action::Movement {
                        kind: kind?,
                        item_id: item_id?,
                        quantity: quantity?,
                        source_id: source_id?,
                        target_id: target_id?,
                        valuation: valuation?,
                        lot_allocations: lot_allocations?,
                    })
                })?
            }
            Some("purchaseReceipt") => {
                let receipt_id = f.uuid("receiptId");
                let target_id = f.uuid("targetId");
                let valuation = optional(obj.contains_key("valuation"), || {
                    nested(&mut f, obj, "valuation", receipt)
                });
                let lot_allocations = optional(obj.contains_key("lotAllocations"), || {
                    list(&mut f, "lotAllocations", 0, 300, allocation)
                });
                f.finish(|| {
                    Some(Action::PurchaseReceipt {
                        receipt_id: receipt_id?,
                        target_id: target_id?,
                        valuation: valuation?,
                        lot_allocations: lot_allocations?,
                    })
                })?
            }
            Some("bom") => {
                let code = f.trimmed("code", 1, 40);
                let product_id = f.uuid("productId");
                let materials = list(&mut f, "materials", 1, 50, material);
                f.finish(|| {
                    Some(Action::Bom {
                        code: code?,
                        product_id: product_id?,
                        materials: materials?,
                    })
                })?
            }
            Some("workOrder") => {
                let code = f.trimmed("code", 1, 40);
                let bom_id = f.uuid("bomId");
                let routing_id = f.optional_uuid("routingId");
                let source_id = f.uuid("sourceId");
                let target_id = f.uuid("targetId");
                let quantity = quantity(&mut f, false);
                f.finish(|| {
                    Some(Action::WorkOrder {
                        code: code?,
                        bom_id: bom_id?,
                        routing_id: routing_id?,
                        source_id: source_id?,
                        target_id: target_id?,
                        quantity: quantity?,
                    })
                })?
            }
            Some("production") => {
                let order_id = f.uuid("orderId");
                let quantity = quantity(&mut f, false);
                let row_version = f.positive("rowVersion", None);
                let lot_allocations = optional(obj.contains_key("lotAllocations"), || {
                    list(&mut f, "lotAllocations", 0, 300, allocation)
                });
                f.finish(|| {
                    Some(Action::Production {
                        order_id: order_id?,
                        quantity: quantity?,
                        row_version: row_version?,
                        lot_allocations: lot_allocations?,
                    })
                })?
            }
            Some("qualityStandard") => {
                let code = f.trimmed("code", 1, 40);
                let item_id = f.uuid("itemId");
                let checks = list(&mut f, "checks", 1, 30, check);
                f.finish(|| {
                    Some(Action::QualityStandard {
                        code: code?,
                        item_id: item_id?,
                        checks: checks?,
                    })
                })?
            }
            Some("inspection") => {
                let entry_id = f.uuid("entryId");
                let standard_id = f.uuid("standardId");
                let readings = list(&mut f, "readings", 1, 30, reading);
                f.finish(|| {
                    Some(Action::Inspection {
                        entry_id: entry_id?,
                        standard_id: standard_id?,
                        readings: readings?,
                    })
                })?
            }
            Some("workCenter") => {
                let code = f.trimmed("code", 1, 40);
                let name = f.trimmed("name", 1, 120);
                f.finish(|| {
                    Some(Action::WorkCenter {
                        code: code?,
                        name: name?,
                    })
                })?
            }
            Some("routing") => {
                let code = f.trimmed("code", 1, 40);
                let bom_id = f.uuid("bomId");
                let operations = list(&mut f, "operations", 1, 30, operation);
                f.finish(|| {
                    Some(Action::Routing {
                        code: code?,
                        bom_id: bom_id?,
                        operations: operations?,
                    })
                })?
            }
            Some("jobCard") => {
                let card_id = f.uuid("cardId");
                let transition = f
                    .one_of("transition", &["START", "COMPLETE"])
                    .map(str::to_owned);
                f.finish(|| {
                    Some(Action::JobCard {
                        card_id: card_id?,
                        transition: transition?,
                    })
                })?
            }

            _ => {
                return Err(validation_problem([(
                    vec![Value::from("action")],
                    DISCRIMINATOR.to_owned(),
                )]));
            }
        };
        Ok(Self {
            org_id: org_id.ok_or_else(ApiProblem::internal)?,
            request_id: request_id.ok_or_else(ApiProblem::internal)?,
            action,
        })
    }

    pub fn name(&self) -> &'static str {
        match &self.action {
            Action::Item { .. } => "item",
            Action::Warehouse { .. } => "warehouse",
            Action::Movement { .. } => "movement",
            Action::PurchaseReceipt { .. } => "purchaseReceipt",
            Action::Bom { .. } => "bom",
            Action::WorkOrder { .. } => "workOrder",
            Action::Production { .. } => "production",
            Action::QualityStandard { .. } => "qualityStandard",
            Action::Inspection { .. } => "inspection",
            Action::WorkCenter { .. } => "workCenter",
            Action::Routing { .. } => "routing",
            Action::JobCard { .. } => "jobCard",
        }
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
    fn hashes_match_all_manufacturing_commands() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/manufacturing.json"
        ))
        .unwrap();
        for (name, count) in [
            ("manufacturing.item", 1),
            ("manufacturing.warehouse", 2),
            ("manufacturing.movement", 7),
            ("manufacturing.purchaseReceipt", 5),
            ("manufacturing.bom", 2),
            ("manufacturing.workOrder", 2),
            ("manufacturing.production", 4),
            ("manufacturing.qualityStandard", 2),
            ("manufacturing.inspection", 2),
            ("manufacturing.workCenter", 1),
            ("manufacturing.routing", 2),
            ("manufacturing.jobCard", 1),
        ] {
            let op = fixture["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|op| op["operation"] == name)
                .unwrap();
            let cases = op["cases"].as_array().unwrap();
            assert_eq!(cases.len(), count);
            for case in cases {
                let cmd = ManufacturingCommand::parse(&case["body"]).unwrap();
                let input = cmd.hash_input();
                assert_eq!(format!("manufacturing.{}", cmd.name()), name);
                assert_eq!(
                    command::stringify(&input),
                    case["serialized"],
                    "{} {}",
                    name,
                    case["name"]
                );
                assert_eq!(command::digest(&input), case["sha256"]);
            }
        }
    }

    #[test]
    fn nested_lot_and_valuation_refinements_keep_their_paths() {
        let id = "a0000000-0000-4000-8000-000000000001";
        let error = ManufacturingCommand::parse(&json!({
            "orgId":id,"requestId":id,"action":"movement","itemId":id,"quantity":"1","kind":"ISSUE",
            "valuation":{"reference":"근거","unitCost":"0"},
            "lotAllocations":[{"itemId":id,"warehouseId":id,"quantity":"-1","direction":"OUT",
                "newLot":{"code":"LOT","manufacturedOn":"2025-11-02","expiresOn":"2025-11-01"}}]
        }))
        .unwrap_err();
        let issues = error.issues.unwrap();
        assert_eq!(issues.len(), 5);
        assert_eq!(issues[0]["path"], json!(["valuation"]));
        assert_eq!(issues[1]["path"], json!(["lotAllocations", 0, "quantity"]));
        assert_eq!(issues[2]["message"], "Invalid input");
        assert_eq!(issues[3]["path"], json!(["lotAllocations", 0, "newLot"]));
        assert_eq!(issues[4]["path"], json!(["lotAllocations", 0]));
    }

    #[test]
    fn query_takes_first_value_and_rejects_empty_org() {
        assert_eq!(Query::parse(Some("page=0x10&page=no")).unwrap().page, 16);
        assert!(Query::parse(Some("orgId=")).is_err());
    }
}
