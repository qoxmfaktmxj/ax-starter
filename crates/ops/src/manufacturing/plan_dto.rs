//! `packages/contracts/manufacturing-planning.ts` planningCommand와 같은 판정과 오류.
use super::dto::{list, quantity};
use ax_kernel::{
    ApiProblem,
    http::search_param,
    validate::{Fields, expect_object, is_uuid, nested, validation_problem},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use utoipa::ToSchema;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = PlanSubassemblyChoice)]
pub struct SubassemblyChoice {
    #[schema(format = Uuid)]
    pub item_id: String,
    #[schema(format = Uuid)]
    pub bom_id: String,
}

/// 계획 수요 행. 수동 계획은 `quantity`, 수주 계획은 `item_id`를 가진다.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = PlanDemandLine)]
pub struct DemandLine {
    #[schema(format = Uuid)]
    pub bom_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, format = Uuid)]
    pub routing_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, pattern = r"^\d{1,12}(\.\d{1,6})?$")]
    pub quantity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, format = Uuid)]
    pub item_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PlanDemand {
    #[schema(pattern = "^(MANUAL|SALES)$")]
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub subassemblies: Option<Vec<SubassemblyChoice>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, format = Uuid)]
    pub order_id: Option<String>,
    pub lines: Vec<DemandLine>,
}

impl PlanDemand {
    pub fn sales(&self) -> bool {
        self.kind == "SALES"
    }
}

#[derive(Debug, Clone)]
pub(super) enum PlanAction {
    Create {
        code: String,
        source_id: String,
        target_id: String,
        demand: PlanDemand,
    },
    Refresh {
        plan_id: String,
        row_version: i64,
    },
    Convert {
        plan_id: String,
        row_version: i64,
    },
    Cancel {
        plan_id: String,
        row_version: i64,
    },
}

#[derive(Debug, Clone)]
pub(super) struct PlanningCommand {
    pub request_id: String,
    pub org_id: String,
    pub action: PlanAction,
}

/// 요청 본문 스키마(OpenAPI 표시용).
#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PlanningCommandBody {
    #[schema(format = Uuid)]
    request_id: String,
    #[schema(format = Uuid)]
    org_id: String,
    #[schema(pattern = "^(create|refresh|convert|cancel)$")]
    action: String,
    #[schema(min_length = 1, max_length = 40)]
    code: Option<String>,
    #[schema(format = Uuid)]
    source_id: Option<String>,
    #[schema(format = Uuid)]
    target_id: Option<String>,
    demand: Option<PlanDemand>,
    #[schema(format = Uuid)]
    plan_id: Option<String>,
    #[schema(minimum = 1)]
    row_version: Option<i64>,
}

const ACTIONS: &str =
    "Invalid discriminator value. Expected 'create' | 'refresh' | 'convert' | 'cancel'";
const KINDS: &str = "Invalid discriminator value. Expected 'MANUAL' | 'SALES'";

fn choice<'a>(f: &mut Fields<'a>, _: &'a Map<String, Value>) -> Option<SubassemblyChoice> {
    let item_id = f.uuid("itemId");
    let bom_id = f.uuid("bomId");
    Some(SubassemblyChoice {
        item_id: item_id?,
        bom_id: bom_id?,
    })
}

fn manual_line<'a>(f: &mut Fields<'a>, _: &'a Map<String, Value>) -> Option<DemandLine> {
    let bom_id = f.uuid("bomId");
    let routing_id = f.optional_uuid("routingId");
    let quantity = quantity(f, false);
    Some(DemandLine {
        bom_id: bom_id?,
        routing_id: routing_id?,
        quantity: Some(quantity?),
        item_id: None,
    })
}

fn sales_line<'a>(f: &mut Fields<'a>, _: &'a Map<String, Value>) -> Option<DemandLine> {
    let bom_id = f.uuid("bomId");
    let routing_id = f.optional_uuid("routingId");
    let item_id = f.uuid("itemId");
    Some(DemandLine {
        bom_id: bom_id?,
        routing_id: routing_id?,
        quantity: None,
        item_id: Some(item_id?),
    })
}

fn demand<'a>(f: &mut Fields<'a>, obj: &'a Map<String, Value>) -> Option<PlanDemand> {
    let kind = match obj.get("kind").and_then(Value::as_str) {
        Some(kind @ ("MANUAL" | "SALES")) => kind,
        _ => {
            f.abort("kind", KINDS);
            return None;
        }
    };
    let subassemblies = if obj.contains_key("subassemblies") {
        list(f, "subassemblies", 0, 100, choice).map(Some)
    } else {
        Some(None)
    };
    let order_id = if kind == "SALES" {
        f.uuid("orderId").map(Some)
    } else {
        Some(None)
    };
    let lines = if kind == "SALES" {
        list(f, "lines", 1, 30, sales_line)
    } else {
        list(f, "lines", 1, 30, manual_line)
    };
    Some(PlanDemand {
        kind: kind.to_owned(),
        subassemblies: subassemblies?,
        order_id: order_id?,
        lines: lines?,
    })
}

impl PlanningCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(body)?;
        let action = match obj.get("action").and_then(Value::as_str) {
            Some(a @ ("create" | "refresh" | "convert" | "cancel")) => a,
            _ => {
                return Err(validation_problem([(
                    vec![Value::from("action")],
                    ACTIONS.to_owned(),
                )]));
            }
        };
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId");
        let org_id = f.uuid("orgId");
        let action = if action == "create" {
            let code = f.trimmed("code", 1, 40);
            let source_id = f.uuid("sourceId");
            let target_id = f.uuid("targetId");
            let demand = nested(&mut f, obj, "demand", demand);
            f.finish(|| {
                Some(PlanAction::Create {
                    code: code?,
                    source_id: source_id?,
                    target_id: target_id?,
                    demand: demand?,
                })
            })?
        } else {
            let plan_id = f.uuid("planId");
            let row_version = f.positive("rowVersion", None);
            f.finish(|| {
                let (plan_id, row_version) = (plan_id?, row_version?);
                Some(match action {
                    "refresh" => PlanAction::Refresh {
                        plan_id,
                        row_version,
                    },
                    "convert" => PlanAction::Convert {
                        plan_id,
                        row_version,
                    },
                    _ => PlanAction::Cancel {
                        plan_id,
                        row_version,
                    },
                })
            })?
        };
        Ok(Self {
            request_id: request_id.ok_or_else(ApiProblem::internal)?,
            org_id: org_id.ok_or_else(ApiProblem::internal)?,
            action,
        })
    }

    pub fn name(&self) -> &'static str {
        match self.action {
            PlanAction::Create { .. } => "create",
            PlanAction::Refresh { .. } => "refresh",
            PlanAction::Convert { .. } => "convert",
            PlanAction::Cancel { .. } => "cancel",
        }
    }

    /// Zod 출력의 키 순서(`...base`, action, 나머지)와 같다.
    pub fn hash_input(&self) -> Value {
        match &self.action {
            PlanAction::Create {
                code,
                source_id,
                target_id,
                demand,
            } => json!({
                "requestId": self.request_id,
                "orgId": self.org_id,
                "action": "create",
                "code": code,
                "sourceId": source_id,
                "targetId": target_id,
                "demand": demand_json(demand),
            }),
            PlanAction::Refresh {
                plan_id,
                row_version,
            }
            | PlanAction::Convert {
                plan_id,
                row_version,
            }
            | PlanAction::Cancel {
                plan_id,
                row_version,
            } => json!({
                "requestId": self.request_id,
                "orgId": self.org_id,
                "planId": plan_id,
                "rowVersion": row_version,
                "action": self.name(),
            }),
        }
    }
}

/// 저장과 해시에 쓰는 수요 JSON. 키 순서는 스키마 순서(kind, subassemblies, orderId, lines)다.
pub(super) fn demand_json(demand: &PlanDemand) -> Value {
    let mut out = Map::new();
    out.insert("kind".into(), Value::from(demand.kind.as_str()));
    if let Some(rows) = &demand.subassemblies {
        out.insert("subassemblies".into(), json!(rows));
    }
    if let Some(order) = &demand.order_id {
        out.insert("orderId".into(), Value::from(order.as_str()));
    }
    let lines = demand
        .lines
        .iter()
        .map(|line| {
            let mut row = Map::new();
            row.insert("bomId".into(), Value::from(line.bom_id.as_str()));
            if let Some(routing) = &line.routing_id {
                row.insert("routingId".into(), Value::from(routing.as_str()));
            }
            if let Some(quantity) = &line.quantity {
                row.insert("quantity".into(), Value::from(quantity.as_str()));
            }
            if let Some(item) = &line.item_id {
                row.insert("itemId".into(), Value::from(item.as_str()));
            }
            Value::Object(row)
        })
        .collect();
    out.insert("lines".into(), Value::Array(lines));
    Value::Object(out)
}

/// `z.uuid().parse(searchParams.get("orgId"))`. 값이 없으면 null 오류다.
pub(super) fn org_query(query: Option<&str>) -> Result<String, ApiProblem> {
    match search_param(query, "orgId") {
        Some(value) if is_uuid(&value) => Ok(value),
        Some(_) => Err(validation_problem([(vec![], "Invalid UUID".to_owned())])),
        None => Err(validation_problem([(
            vec![],
            "Invalid input: expected string, received null".to_owned(),
        )])),
    }
}
