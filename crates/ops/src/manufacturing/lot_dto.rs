//! `packages/contracts/inventory-lot.ts` inventoryLotCommand와 LOT 조회 조건(route.ts의 Zod)과 같은 판정.
use super::{
    LotMetadata,
    dto::{list, metadata, quantity},
};
use ax_kernel::{
    ApiProblem,
    http::{search_param, search_params},
    validate::{Fields, expect_object, is_uuid, nested, validation_problem},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct OpeningBalance {
    #[schema(format = Uuid)]
    pub warehouse_id: String,
    #[schema(pattern = r"^\d{1,18}(\.\d{1,6})?$")]
    pub quantity: String,
    pub lot: LotMetadata,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct LotCommand {
    #[schema(pattern = "^open$")]
    pub action: String,
    #[schema(format = Uuid)]
    pub org_id: String,
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub item_id: String,
    #[schema(min_length = 1, max_length = 200)]
    pub reference: String,
    #[schema(max_items = 1000)]
    pub balances: Vec<OpeningBalance>,
}

fn balance<'a>(f: &mut Fields<'a>, obj: &'a Map<String, Value>) -> Option<OpeningBalance> {
    let warehouse_id = f.uuid("warehouseId");
    let quantity = quantity(f, true);
    let lot = nested(f, obj, "lot", metadata);
    Some(OpeningBalance {
        warehouse_id: warehouse_id?,
        quantity: quantity?,
        lot: lot?,
    })
}

impl LotCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(body)?;
        let mut f = Fields::new(obj);
        if obj.get("action").and_then(Value::as_str) != Some("open") {
            f.fail("action", "Invalid input: expected \"open\"");
        }
        let org_id = f.uuid("orgId");
        let request_id = f.uuid("requestId");
        let item_id = f.uuid("itemId");
        let reference = f.trimmed("reference", 1, 200);
        let balances = list(&mut f, "balances", 0, 1000, balance);
        f.finish(|| {
            Some(Self {
                action: "open".to_owned(),
                org_id: org_id?,
                request_id: request_id?,
                item_id: item_id?,
                reference: reference?,
                balances: balances?,
            })
        })
    }

    /// Zod 출력과 같은 키 순서다. 선택 키(expiresOn)는 없으면 빠진다.
    pub fn hash_input(&self) -> Value {
        json!(self)
    }
}

/// GET /api/manufacturing/lots: `z.uuid().nullable()`를 orgId, lotId 순서로 따로 검사한다.
pub(super) fn workspace_query(
    query: Option<&str>,
) -> Result<(Option<String>, Option<String>), ApiProblem> {
    let read = |key: &str| match search_param(query, key) {
        Some(value) if is_uuid(&value) => Ok(Some(value)),
        Some(_) => Err(validation_problem([(vec![], "Invalid UUID".to_owned())])),
        None => Ok(None),
    };
    Ok((read("orgId")?, read("lotId")?))
}

#[derive(Debug, Clone)]
pub(super) enum OptionsSource {
    Manufacturing,
    Sales {
        source_id: String,
        warehouse_id: String,
        item_ids: Option<Vec<String>>,
    },
    Subcontract {
        receive: bool,
        order_id: String,
    },
}

const PURPOSES: &str = "Invalid discriminator value. Expected 'manufacturing' | 'sales' | 'subcontractSend' | 'subcontractReceive'";

/// `querySchema.parse({ purpose: "manufacturing", ...Object.fromEntries(searchParams) })`.
/// 같은 이름이 여러 번 오면 마지막 값이다.
pub(super) fn options_query(query: Option<&str>) -> Result<(String, OptionsSource), ApiProblem> {
    let mut obj = Map::new();
    obj.insert("purpose".into(), Value::from("manufacturing"));
    for (key, value) in search_params(query) {
        obj.insert(key, value);
    }
    let purpose = obj
        .get("purpose")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if !matches!(
        purpose.as_str(),
        "manufacturing" | "sales" | "subcontractSend" | "subcontractReceive"
    ) {
        return Err(validation_problem([(
            vec![Value::from("purpose")],
            PURPOSES.to_owned(),
        )]));
    }
    let mut f = Fields::new(&obj);
    let org_id = f.uuid("orgId");
    let source = match purpose.as_str() {
        "manufacturing" => Some(OptionsSource::Manufacturing),
        "sales" => {
            let source_id = f.uuid("sourceId");
            let warehouse_id = f.uuid("warehouseId");
            let item_ids = item_ids(&mut f, &obj);
            (|| {
                Some(OptionsSource::Sales {
                    source_id: source_id?,
                    warehouse_id: warehouse_id?,
                    item_ids: item_ids?,
                })
            })()
        }
        _ => f
            .uuid("orderId")
            .map(|order_id| OptionsSource::Subcontract {
                receive: purpose == "subcontractReceive",
                order_id,
            }),
    };
    f.finish(|| Some((org_id?, source?)))
}

/// `z.string().transform(split(",")).pipe(z.array(z.uuid()).min(1).max(20)).optional()`.
fn item_ids(f: &mut Fields<'_>, obj: &Map<String, Value>) -> Option<Option<Vec<String>>> {
    if !obj.contains_key("itemIds") {
        return Some(None);
    }
    let text = f.string("itemIds")?;
    let parts: Vec<&str> = text.split(',').collect();
    let mut ok = true;
    if parts.len() > 20 {
        f.fail("itemIds", "Too big: expected array to have <=20 items");
        ok = false;
    }
    for (index, part) in parts.iter().enumerate() {
        if !is_uuid(part) {
            f.fail_path(
                vec![Value::from("itemIds"), Value::from(index)],
                "Invalid UUID",
            );
            ok = false;
        }
    }
    ok.then(|| Some(parts.into_iter().map(str::to_owned).collect()))
}
