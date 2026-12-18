//! `packages/contracts/nonconformance.ts` nonconformanceCommand와 같은 판정과 오류.
//! 해시 입력의 키 순서는 Zod 결과처럼 각 객체 스키마의 선언 순서를 따른다.
use super::dto::{InspectionReading, LotAllocation, allocation, list, quantity};
use ax_kernel::{
    ApiProblem,
    http::search_param,
    validate::{Fields, expect_object, is_uuid, validation_problem},
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use utoipa::ToSchema;

const ACTIONS: &str =
    "Invalid discriminator value. Expected 'create' | 'rework' | 'reinspect' | 'scrap' | 'release'";

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReworkComponent {
    #[schema(format = Uuid)]
    pub item_id: String,
    #[schema(format = Uuid)]
    pub warehouse_id: String,
    #[schema(pattern = r"^\d{1,12}(\.\d{1,6})?$")]
    pub quantity: String,
}

/// 처리(rework, scrap, release)가 공유하는 대상 부적합과 수량.
#[derive(Debug, Clone)]
pub struct DispositionTarget {
    pub nonconformance_id: String,
    pub row_version: i64,
    pub quantity: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub enum NcAction {
    Create {
        code: String,
        inspection_id: String,
        lot_id: Option<String>,
        warehouse_id: String,
        quarantine_warehouse_id: String,
        quantity: String,
        reason: String,
    },
    Rework {
        target: DispositionTarget,
        code: String,
        components: Vec<ReworkComponent>,
        lot_allocations: Option<Vec<LotAllocation>>,
    },
    Reinspect {
        disposition_id: String,
        row_version: i64,
        standard_id: String,
        readings: Vec<InspectionReading>,
    },
    Scrap {
        target: DispositionTarget,
        loss_account_id: Option<String>,
    },
    Release {
        target: DispositionTarget,
    },
}

#[derive(Debug, Clone)]
pub struct NonconformanceCommand {
    pub org_id: String,
    pub request_id: String,
    pub action: NcAction,
}

/// OpenAPI 전용 본문 설명. 실제 판정은 [`NonconformanceCommand::parse`]가 한다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct NonconformanceCommandBody {
    #[schema(pattern = "^(create|rework|reinspect|scrap|release)$")]
    action: String,
    #[schema(format = Uuid)]
    org_id: String,
    #[schema(format = Uuid)]
    request_id: String,
    #[schema(nullable = false, format = Uuid)]
    inspection_id: Option<String>,
    #[schema(nullable = false, format = Uuid)]
    nonconformance_id: Option<String>,
    #[schema(nullable = false, format = Uuid)]
    disposition_id: Option<String>,
    #[schema(nullable = false)]
    row_version: Option<i64>,
    #[schema(nullable = false)]
    code: Option<String>,
    #[schema(nullable = false)]
    quantity: Option<String>,
    #[schema(nullable = false)]
    reason: Option<String>,
    #[schema(nullable = false, format = Uuid)]
    lot_id: Option<String>,
    #[schema(nullable = false, format = Uuid)]
    warehouse_id: Option<String>,
    #[schema(nullable = false, format = Uuid)]
    quarantine_warehouse_id: Option<String>,
    #[schema(nullable = false, format = Uuid)]
    standard_id: Option<String>,
    #[schema(nullable = false, format = Uuid)]
    loss_account_id: Option<String>,
    #[schema(nullable = false)]
    components: Option<Vec<ReworkComponent>>,
    #[schema(nullable = false)]
    readings: Option<Vec<InspectionReading>>,
    #[schema(nullable = false)]
    lot_allocations: Option<Vec<LotAllocation>>,
}

fn component(f: &mut Fields<'_>, _: &Map<String, Value>) -> Option<ReworkComponent> {
    let item_id = f.uuid("itemId");
    let warehouse_id = f.uuid("warehouseId");
    let quantity = quantity(f, false);
    Some(ReworkComponent {
        item_id: item_id?,
        warehouse_id: warehouse_id?,
        quantity: quantity?,
    })
}

fn reading(f: &mut Fields<'_>, _: &Map<String, Value>) -> Option<InspectionReading> {
    let code = f.trimmed("code", 1, 40);
    let value = f.trimmed("value", 1, 30);
    let note = f.trimmed("note", 0, 500);
    Some(InspectionReading {
        code: code?,
        value: value?,
        note: note?,
    })
}

fn target(f: &mut Fields<'_>) -> Option<DispositionTarget> {
    let nonconformance_id = f.uuid("nonconformanceId");
    let row_version = f.positive("rowVersion", None);
    let quantity = quantity(f, false);
    let reason = f.trimmed("reason", 1, 500);
    Some(DispositionTarget {
        nonconformance_id: nonconformance_id?,
        row_version: row_version?,
        quantity: quantity?,
        reason: reason?,
    })
}

impl NonconformanceCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(body)?;
        let action = match obj.get("action").and_then(Value::as_str) {
            Some(a @ ("create" | "rework" | "reinspect" | "scrap" | "release")) => a,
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
        let parsed = match action {
            "create" => {
                let code = f.trimmed("code", 1, 40);
                let inspection_id = f.uuid("inspectionId");
                let lot_id = f.optional_uuid("lotId");
                let warehouse_id = f.uuid("warehouseId");
                let quarantine_warehouse_id = f.uuid("quarantineWarehouseId");
                let quantity = quantity(&mut f, false);
                let reason = f.trimmed("reason", 1, 500);
                f.finish(|| {
                    Some(NcAction::Create {
                        code: code?,
                        inspection_id: inspection_id?,
                        lot_id: lot_id?,
                        warehouse_id: warehouse_id?,
                        quarantine_warehouse_id: quarantine_warehouse_id?,
                        quantity: quantity?,
                        reason: reason?,
                    })
                })?
            }
            "rework" => {
                let target = target(&mut f);
                let code = f.trimmed("code", 1, 40);
                let components = list(&mut f, "components", 0, 20, component);
                let lot_allocations = if obj.contains_key("lotAllocations") {
                    list(&mut f, "lotAllocations", 0, 300, allocation).map(Some)
                } else {
                    Some(None)
                };
                f.finish(|| {
                    Some(NcAction::Rework {
                        target: target?,
                        code: code?,
                        components: components?,
                        lot_allocations: lot_allocations?,
                    })
                })?
            }
            "reinspect" => {
                let disposition_id = f.uuid("dispositionId");
                let row_version = f.positive("rowVersion", None);
                let standard_id = f.uuid("standardId");
                let readings = list(&mut f, "readings", 1, 30, reading);
                f.finish(|| {
                    Some(NcAction::Reinspect {
                        disposition_id: disposition_id?,
                        row_version: row_version?,
                        standard_id: standard_id?,
                        readings: readings?,
                    })
                })?
            }
            "scrap" => {
                let target = target(&mut f);
                let loss_account_id = f.optional_uuid("lossAccountId");
                f.finish(|| {
                    Some(NcAction::Scrap {
                        target: target?,
                        loss_account_id: loss_account_id?,
                    })
                })?
            }
            _ => {
                let target = target(&mut f);
                f.finish(|| Some(NcAction::Release { target: target? }))?
            }
        };
        Ok(Self {
            org_id: org_id.ok_or_else(ApiProblem::internal)?,
            request_id: request_id.ok_or_else(ApiProblem::internal)?,
            action: parsed,
        })
    }

    pub fn name(&self) -> &'static str {
        match &self.action {
            NcAction::Create { .. } => "create",
            NcAction::Rework { .. } => "rework",
            NcAction::Reinspect { .. } => "reinspect",
            NcAction::Scrap { .. } => "scrap",
            NcAction::Release { .. } => "release",
        }
    }

    /// Zod 결과와 같은 키 순서의 해시 입력.
    pub fn hash_input(&self) -> Value {
        let mut out = Map::new();
        out.insert("orgId".into(), json!(self.org_id));
        out.insert("requestId".into(), json!(self.request_id));
        let put_target = |out: &mut Map<String, Value>, t: &DispositionTarget| {
            out.insert("nonconformanceId".into(), json!(t.nonconformance_id));
            out.insert("rowVersion".into(), json!(t.row_version));
            out.insert("quantity".into(), json!(t.quantity));
            out.insert("reason".into(), json!(t.reason));
        };
        match &self.action {
            NcAction::Create {
                code,
                inspection_id,
                lot_id,
                warehouse_id,
                quarantine_warehouse_id,
                quantity,
                reason,
            } => {
                out.insert("action".into(), json!("create"));
                out.insert("code".into(), json!(code));
                out.insert("inspectionId".into(), json!(inspection_id));
                if let Some(lot) = lot_id {
                    out.insert("lotId".into(), json!(lot));
                }
                out.insert("warehouseId".into(), json!(warehouse_id));
                out.insert(
                    "quarantineWarehouseId".into(),
                    json!(quarantine_warehouse_id),
                );
                out.insert("quantity".into(), json!(quantity));
                out.insert("reason".into(), json!(reason));
            }
            NcAction::Rework {
                target,
                code,
                components,
                lot_allocations,
            } => {
                put_target(&mut out, target);
                out.insert("action".into(), json!("rework"));
                out.insert("code".into(), json!(code));
                out.insert("components".into(), json!(components));
                if let Some(rows) = lot_allocations {
                    out.insert("lotAllocations".into(), json!(rows));
                }
            }
            NcAction::Reinspect {
                disposition_id,
                row_version,
                standard_id,
                readings,
            } => {
                out.insert("action".into(), json!("reinspect"));
                out.insert("dispositionId".into(), json!(disposition_id));
                out.insert("rowVersion".into(), json!(row_version));
                out.insert("standardId".into(), json!(standard_id));
                out.insert("readings".into(), json!(readings));
            }
            NcAction::Scrap {
                target,
                loss_account_id,
            } => {
                put_target(&mut out, target);
                out.insert("action".into(), json!("scrap"));
                if let Some(account) = loss_account_id {
                    out.insert("lossAccountId".into(), json!(account));
                }
            }
            NcAction::Release { target } => {
                put_target(&mut out, target);
                out.insert("action".into(), json!("release"));
            }
        }
        Value::Object(out)
    }
}

/// `z.uuid().nullable().parse(searchParams.get("orgId"))`.
pub(super) fn org_query(query: Option<&str>) -> Result<Option<String>, ApiProblem> {
    match search_param(query, "orgId") {
        None => Ok(None),
        Some(raw) if is_uuid(&raw) => Ok(Some(raw)),
        Some(_) => Err(validation_problem([(vec![], "Invalid UUID".to_owned())])),
    }
}
