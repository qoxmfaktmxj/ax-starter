//! `packages/contracts/subcontract.ts` subcontractCommand, subcontractQuery와 같은 판정과 오류.
//! 해시 입력의 키 순서는 Zod 결과처럼 스키마 선언 순서(orgId, requestId, quantity, action, ...)다.
use crate::manufacturing::{LotAllocation, allocation, list, quantity_field};
use ax_kernel::{
    ApiProblem,
    http::search_params,
    validate::{Fields, expect_object, js_number_value, validation_problem},
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use utoipa::ToSchema;

const ACTIONS: &str = "Invalid discriminator value. Expected 'order' | 'send' | 'receive'";

#[derive(Debug, Clone)]
pub enum ScAction {
    Order {
        supplier_id: String,
        bom_id: String,
        source_id: String,
        target_id: String,
    },
    Move {
        send: bool,
        order_id: String,
        row_version: i64,
        lot_allocations: Option<Vec<LotAllocation>>,
    },
}

#[derive(Debug, Clone)]
pub struct SubcontractCommand {
    pub org_id: String,
    pub request_id: String,
    pub quantity: String,
    pub action: ScAction,
}

/// OpenAPI 전용 본문 설명. 실제 판정은 [`SubcontractCommand::parse`]가 한다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct SubcontractCommandBody {
    #[schema(pattern = "^(order|send|receive)$")]
    action: String,
    #[schema(format = Uuid)]
    org_id: String,
    #[schema(format = Uuid)]
    request_id: String,
    #[schema(pattern = r"^\d{1,12}(\.\d{1,6})?$")]
    quantity: String,
    #[schema(nullable = false, format = Uuid)]
    supplier_id: Option<String>,
    #[schema(nullable = false, format = Uuid)]
    bom_id: Option<String>,
    #[schema(nullable = false, format = Uuid)]
    source_id: Option<String>,
    #[schema(nullable = false, format = Uuid)]
    target_id: Option<String>,
    #[schema(nullable = false, format = Uuid)]
    order_id: Option<String>,
    #[schema(nullable = false, minimum = 1)]
    row_version: Option<i64>,
    #[schema(nullable = false, max_items = 300)]
    lot_allocations: Option<Vec<LotAllocation>>,
}

impl SubcontractCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(body)?;
        let action = match obj.get("action").and_then(Value::as_str) {
            Some(a @ ("order" | "send" | "receive")) => a,
            _ => {
                return Err(validation_problem([(
                    vec![Value::from("action")],
                    ACTIONS.to_owned(),
                )]));
            }
        };
        let mut f = Fields::new(obj);
        let org_id = f.uuid("orgId");
        let request_id = f.uuid("requestId");
        let quantity = quantity_field(&mut f, false);
        let parsed = if action == "order" {
            let supplier_id = f.uuid("supplierId");
            let bom_id = f.uuid("bomId");
            let source_id = f.uuid("sourceId");
            let target_id = f.uuid("targetId");
            f.finish(|| {
                Some(ScAction::Order {
                    supplier_id: supplier_id?,
                    bom_id: bom_id?,
                    source_id: source_id?,
                    target_id: target_id?,
                })
            })?
        } else {
            let order_id = f.uuid("orderId");
            let row_version = f.int("rowVersion", 1., None);
            let lot_allocations = if obj.contains_key("lotAllocations") {
                list(&mut f, "lotAllocations", 0, 300, allocation).map(Some)
            } else {
                Some(None)
            };
            f.finish(|| {
                Some(ScAction::Move {
                    send: action == "send",
                    order_id: order_id?,
                    row_version: row_version?,
                    lot_allocations: lot_allocations?,
                })
            })?
        };
        Ok(Self {
            org_id: org_id.ok_or_else(ApiProblem::internal)?,
            request_id: request_id.ok_or_else(ApiProblem::internal)?,
            quantity: quantity.ok_or_else(ApiProblem::internal)?,
            action: parsed,
        })
    }

    pub fn name(&self) -> &'static str {
        match &self.action {
            ScAction::Order { .. } => "order",
            ScAction::Move { send: true, .. } => "send",
            ScAction::Move { .. } => "receive",
        }
    }

    /// Zod 결과와 같은 키 순서의 해시 입력.
    pub fn hash_input(&self) -> Value {
        let mut out = Map::new();
        out.insert("orgId".into(), json!(self.org_id));
        out.insert("requestId".into(), json!(self.request_id));
        out.insert("quantity".into(), json!(self.quantity));
        out.insert("action".into(), json!(self.name()));
        match &self.action {
            ScAction::Order {
                supplier_id,
                bom_id,
                source_id,
                target_id,
            } => {
                out.insert("supplierId".into(), json!(supplier_id));
                out.insert("bomId".into(), json!(bom_id));
                out.insert("sourceId".into(), json!(source_id));
                out.insert("targetId".into(), json!(target_id));
            }
            ScAction::Move {
                order_id,
                row_version,
                lot_allocations,
                ..
            } => {
                out.insert("orderId".into(), json!(order_id));
                out.insert("rowVersion".into(), json!(row_version));
                if let Some(rows) = lot_allocations {
                    out.insert("lotAllocations".into(), json!(rows));
                }
            }
        }
        Value::Object(out)
    }
}

/// `subcontractQuery.parse(Object.fromEntries(searchParams))`. 같은 이름은 마지막 값이다.
#[derive(Debug)]
pub struct SubcontractQuery {
    pub org_id: Option<String>,
    pub page: i64,
}

impl SubcontractQuery {
    pub fn parse(raw: Option<&str>) -> Result<Self, ApiProblem> {
        let obj = search_params(raw);
        let mut f = Fields::new(&obj);
        let org_id = f.optional_uuid("orgId");
        let page = if obj.contains_key("page") {
            f.checked_int("page", js_number_value(obj.get("page")), 1., Some(10000.))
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
