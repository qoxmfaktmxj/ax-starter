//! `packages/server/manufacturing/planning-bom.ts`의 BOM 전개.
//! 수량은 10^-12 단위 정수로 계산한다. 작업지시 잔량과 자재 소요의 곱(소수 6자리 x 6자리)을 정확히 보존한다.
//! TS는 유효숫자 40자리 Decimal이다. i128 범위(약 1.7e26 단위)를 넘는 값은 계산 불가로 거부한다.
use std::collections::{HashMap, HashSet};

use ax_kernel::ApiProblem;
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value};

use super::plan_dto::SubassemblyChoice;

pub(super) const SCALE: i128 = 1_000_000_000_000;

pub(super) fn plan_invalid(message: &str) -> ApiProblem {
    ApiProblem::new(StatusCode::BAD_REQUEST, "INVALID_PRODUCTION_PLAN", message)
}

fn overflow() -> ApiProblem {
    plan_invalid("BOM 전개 수량이 소수점 여섯 자리를 초과합니다.")
}

/// 10진 문자열(부호, 소수 12자리 이하)을 10^-12 단위 정수로 바꾼다.
pub(super) fn qty(text: &str) -> Result<i128, ApiProblem> {
    let negative = text.starts_with('-');
    let body = text.strip_prefix('-').unwrap_or(text);
    let (whole, fraction) = body.split_once('.').unwrap_or((body, ""));
    let fraction = fraction.trim_end_matches('0');
    if whole.is_empty()
        || fraction.len() > 12
        || !whole.bytes().all(|b| b.is_ascii_digit())
        || !fraction.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(ApiProblem::internal());
    }
    let mut value = whole
        .parse::<i128>()
        .map_err(|_| overflow())?
        .checked_mul(SCALE)
        .ok_or_else(overflow)?;
    if !fraction.is_empty() {
        let part = fraction.parse::<i128>().map_err(|_| overflow())?
            * 10i128.pow(12 - fraction.len() as u32);
        value = value.checked_add(part).ok_or_else(overflow)?;
    }
    Ok(if negative { -value } else { value })
}

/// Decimal.js `toFixed()`: 지수 표기 없이 뒤쪽 0을 뺀다.
pub(super) fn text(value: i128) -> String {
    let sign = if value < 0 { "-" } else { "" };
    let abs = value.unsigned_abs();
    let scale = SCALE as u128;
    let fraction = format!("{:012}", abs % scale);
    let fraction = fraction.trim_end_matches('0');
    if fraction.is_empty() {
        format!("{sign}{}", abs / scale)
    } else {
        format!("{sign}{}.{fraction}", abs / scale)
    }
}

/// `a.times(material)`. BOM 소요량은 소수 6자리 이하이므로 10^-6 단위로 곱한다.
/// 결과의 소수부가 `places`자리를 넘으면 None이다.
pub(super) fn times(a: i128, material: &str, places: u32) -> Result<Option<i128>, ApiProblem> {
    let material = super::quantity::scaled(material).map_err(|_| ApiProblem::internal())?;
    let product = a.checked_mul(material).ok_or_else(overflow)?;
    if product % 10i128.pow(18 - places) != 0 {
        return Ok(None);
    }
    Ok(Some(product / 1_000_000))
}

pub(super) fn add(
    map: &mut HashMap<String, i128>,
    key: String,
    value: i128,
) -> Result<(), ApiProblem> {
    let slot = map.entry(key).or_insert(0);
    *slot = slot.checked_add(value).ok_or_else(overflow)?;
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BomMaterial {
    pub item_id: String,
    pub quantity: String,
}

#[derive(Debug, Clone)]
pub(super) struct Bom {
    pub id: String,
    pub product_id: String,
    pub materials: Vec<BomMaterial>,
}

#[derive(Debug, Clone)]
pub(super) struct PlanProduct {
    pub bom: Bom,
    pub quantity: String,
    pub routing_id: Option<String>,
}

#[derive(Debug, Clone)]
pub(super) struct Work {
    pub bom_id: String,
    pub routing_id: Option<String>,
    pub target_id: String,
    pub quantity: String,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Balance {
    pub on_hand: i128,
    pub incoming: i128,
    pub committed: i128,
    pub available: i128,
}

/// 창고와 품목별 재고, 입고 예정, 할당 수량. 키는 TS와 같이 원문 창고 ID + 원문 품목 ID다.
pub(super) struct Ledger {
    pub stock: HashMap<String, i128>,
    pub incoming: HashMap<String, i128>,
    pub committed: HashMap<String, i128>,
}

impl Ledger {
    fn at(map: &HashMap<String, i128>, key: &str) -> i128 {
        map.get(key).copied().unwrap_or(0)
    }

    pub fn amounts(&self, warehouse: &str, item: &str) -> Balance {
        let key = format!("{warehouse}{item}");
        let on_hand = Self::at(&self.stock, &key);
        let incoming = Self::at(&self.incoming, &key);
        let committed = Self::at(&self.committed, &key);
        Balance {
            on_hand,
            incoming,
            committed,
            available: (on_hand + incoming - committed).max(0),
        }
    }

    pub fn reserve(
        &mut self,
        warehouse: &str,
        item: &str,
        quantity: i128,
    ) -> Result<(), ApiProblem> {
        add(&mut self.committed, format!("{warehouse}{item}"), quantity)
    }
}

struct Graph {
    boms: HashMap<String, Option<Bom>>,
    ordered: Vec<String>,
}

fn build_graph(
    products: &[PlanProduct],
    catalog: &[Bom],
    selected: &[SubassemblyChoice],
    ignore_unused: bool,
) -> Result<Graph, ApiProblem> {
    let mut by_item: HashMap<&str, Vec<&Bom>> = HashMap::new();
    for bom in catalog {
        by_item
            .entry(bom.product_id.as_str())
            .or_default()
            .push(bom);
    }
    let by_id: HashMap<&str, &Bom> = catalog.iter().map(|b| (b.id.as_str(), b)).collect();
    let mut chosen: HashMap<String, Bom> = products
        .iter()
        .map(|p| (p.bom.product_id.clone(), p.bom.clone()))
        .collect();
    for choice in selected {
        match by_id.get(choice.bom_id.as_str()) {
            Some(bom)
                if bom.product_id == choice.item_id && !chosen.contains_key(&choice.item_id) =>
            {
                chosen.insert(choice.item_id.clone(), (*bom).clone());
            }
            _ => {
                return Err(plan_invalid(
                    "반제품마다 해당 품목의 BOM을 하나만 선택하세요.",
                ));
            }
        }
    }

    let mut graph: HashMap<String, Option<Bom>> = HashMap::new();
    let mut keys: Vec<String> = Vec::new();
    let mut frontier: Vec<String> = products.iter().map(|p| p.bom.product_id.clone()).collect();
    let mut incoming: HashMap<String, usize> = HashMap::new();
    let mut index = 0;
    while index < frontier.len() {
        let item = frontier[index].clone();
        index += 1;
        if graph.contains_key(&item) {
            continue;
        }
        let options = by_item
            .get(item.as_str())
            .map(Vec::as_slice)
            .unwrap_or_default();
        let bom = chosen
            .get(&item)
            .cloned()
            .or_else(|| (options.len() == 1).then(|| options[0].clone()));
        if bom.is_none() && options.len() > 1 {
            return Err(plan_invalid("BOM이 여러 개인 반제품의 BOM을 선택하세요."));
        }
        if let Some(bom) = &bom {
            for material in &bom.materials {
                frontier.push(material.item_id.clone());
                *incoming.entry(material.item_id.clone()).or_insert(0) += 1;
            }
        }
        keys.push(item.clone());
        graph.insert(item, bom);
    }
    if !ignore_unused && selected.iter().any(|c| !graph.contains_key(&c.item_id)) {
        return Err(plan_invalid("계획에 포함된 반제품의 BOM을 선택하세요."));
    }

    // 공유 하위 품목은 모든 상위 소요를 합친 뒤 전개한다.
    let mut remaining = incoming.clone();
    let mut ordered: Vec<String> = keys
        .iter()
        .filter(|k| !incoming.contains_key(*k))
        .cloned()
        .collect();
    let mut cursor = 0;
    while cursor < ordered.len() {
        let item = ordered[cursor].clone();
        cursor += 1;
        if let Some(Some(bom)) = graph.get(&item) {
            for material in &bom.materials {
                let left = remaining.entry(material.item_id.clone()).or_insert(0);
                *left = left.saturating_sub(1);
                if *left == 0 {
                    ordered.push(material.item_id.clone());
                }
            }
        }
    }
    if ordered.len() != graph.len() {
        return Err(plan_invalid(
            "BOM에 순환 참조가 있습니다. 구성 품목을 확인하세요.",
        ));
    }
    Ok(Graph {
        boms: graph,
        ordered,
    })
}

fn projected(row: &mut Map<String, Value>, balance: Balance) {
    row.insert("onHand".into(), Value::from(text(balance.on_hand)));
    row.insert("incoming".into(), Value::from(text(balance.incoming)));
    row.insert("committed".into(), Value::from(text(balance.committed)));
}

pub(super) struct Expanded {
    pub calculation: Value,
    pub work: Vec<Work>,
}

#[allow(clippy::too_many_arguments)]
pub(super) fn expand(
    selected: &[PlanProduct],
    catalog: &[Bom],
    choices: &[SubassemblyChoice],
    source_id: &str,
    target_id: &str,
    ledger: &mut Ledger,
    ignore_unused: bool,
) -> Result<Expanded, ApiProblem> {
    let graph = build_graph(selected, catalog, choices, ignore_unused)?;
    let mut root: HashMap<String, (Option<String>, i128)> = HashMap::new();
    let mut products = Vec::new();
    for product in selected {
        let balance = ledger.amounts(target_id, &product.bom.product_id);
        let demand = qty(&product.quantity)?;
        let to_produce = (demand - balance.available).max(0);
        let mut row = Map::new();
        row.insert(
            "itemId".into(),
            Value::from(product.bom.product_id.as_str()),
        );
        row.insert("bomId".into(), Value::from(product.bom.id.as_str()));
        if let Some(routing) = &product.routing_id {
            row.insert("routingId".into(), Value::from(routing.as_str()));
        }
        row.insert("demand".into(), Value::from(text(demand)));
        projected(&mut row, balance);
        row.insert("toProduce".into(), Value::from(text(to_produce)));
        ledger.reserve(target_id, &product.bom.product_id, demand)?;
        root.insert(
            product.bom.product_id.clone(),
            (product.routing_id.clone(), to_produce),
        );
        products.push(Value::Object(row));
    }

    let mut required: HashMap<String, i128> = HashMap::new();
    let mut subassemblies = Vec::new();
    let mut materials: Vec<(String, Value)> = Vec::new();
    let mut work_by_item: HashMap<String, Vec<Work>> = HashMap::new();
    for item in &graph.ordered {
        let bom = graph.boms.get(item).cloned().flatten();
        let product = root.get(item);
        let needed = required.get(item).copied().unwrap_or(0);
        let mut child = 0;
        if needed > 0 {
            let balance = ledger.amounts(source_id, item);
            child = (needed - balance.available).max(0);
            let mut row = Map::new();
            row.insert("itemId".into(), Value::from(item.as_str()));
            projected(&mut row, balance);
            row.insert("required".into(), Value::from(text(needed)));
            row.insert("shortage".into(), Value::from(text(child)));
            if let Some(bom) = &bom {
                row.insert("bomId".into(), Value::from(bom.id.as_str()));
                row.insert("toProduce".into(), Value::from(text(child)));
                subassemblies.push(Value::Object(row));
            } else {
                materials.push((item.clone(), Value::Object(row)));
            }
        }
        let Some(bom) = bom else { continue };
        let root_qty = product.map_or(0, |(_, q)| *q);
        let total = root_qty.checked_add(child).ok_or_else(overflow)?;
        if total == 0 {
            continue;
        }
        let routing = product.and_then(|(r, _)| r.clone());
        let mut work = Vec::new();
        let mut append = |warehouse: &str, quantity: i128| -> Result<(), ApiProblem> {
            if quantity == 0 {
                return Ok(());
            }
            if quantity >= 1_000_000_000_000_000_000 * SCALE {
                return Err(plan_invalid(
                    "작업지시 수량의 정수부는 18자리 이하여야 합니다.",
                ));
            }
            work.push(Work {
                bom_id: bom.id.clone(),
                routing_id: routing.clone(),
                target_id: warehouse.to_owned(),
                quantity: text(quantity),
            });
            Ok(())
        };
        if source_id == target_id {
            append(target_id, total)?;
        } else {
            append(source_id, child)?;
            append(target_id, root_qty)?;
        }
        work_by_item.insert(item.clone(), work);
        for material in &bom.materials {
            let amount = times(total, &material.quantity, 6)?
                .ok_or_else(|| plan_invalid("BOM 전개 수량이 소수점 여섯 자리를 초과합니다."))?;
            add(&mut required, material.item_id.clone(), amount)?;
        }
    }

    materials.sort_by(|a, b| a.0.cmp(&b.0));
    let order: Vec<String> = if subassemblies.is_empty() {
        selected.iter().map(|p| p.bom.product_id.clone()).collect()
    } else {
        graph.ordered.iter().rev().cloned().collect()
    };
    let work = order
        .iter()
        .flat_map(|item| work_by_item.get(item).cloned().unwrap_or_default())
        .collect();
    let mut calculation = Map::new();
    calculation.insert("products".into(), Value::Array(products));
    calculation.insert(
        "materials".into(),
        Value::Array(materials.into_iter().map(|(_, v)| v).collect()),
    );
    if !subassemblies.is_empty() {
        calculation.insert("subassemblies".into(), Value::Array(subassemblies));
    }
    Ok(Expanded {
        calculation: Value::Object(calculation),
        work,
    })
}

/// 같은 완제품 중복 여부(원문 문자열 기준).
pub(super) fn has_duplicate(products: &[PlanProduct]) -> bool {
    let mut seen = HashSet::new();
    products
        .iter()
        .any(|p| !seen.insert(p.bom.product_id.as_str()))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn text_matches_decimal_to_fixed() {
        assert_eq!(text(qty("3.500000").unwrap()), "3.5");
        assert_eq!(text(qty("0").unwrap()), "0");
        assert_eq!(text(qty("-12.000000").unwrap()), "-12");
        assert_eq!(text(qty("0.000000000001").unwrap()), "0.000000000001");
    }

    #[test]
    fn times_keeps_twelve_places_and_rejects_more_than_six_when_asked() {
        let a = qty("0.5").unwrap();
        assert_eq!(
            text(times(a, "0.000001", 12).unwrap().unwrap()),
            "0.0000005"
        );
        assert!(times(a, "0.000001", 6).unwrap().is_none());
        assert_eq!(
            text(times(qty("2").unwrap(), "1.25", 6).unwrap().unwrap()),
            "2.5"
        );
    }

    fn bom(id: &str, product: &str, materials: &[(&str, &str)]) -> Bom {
        Bom {
            id: id.into(),
            product_id: product.into(),
            materials: materials
                .iter()
                .map(|(i, q)| BomMaterial {
                    item_id: (*i).into(),
                    quantity: (*q).into(),
                })
                .collect(),
        }
    }

    #[test]
    fn shared_child_aggregates_before_expansion_and_orders_work_bottom_up() {
        // P -> A(1), B(2); A -> B(1). B는 A와 P를 모두 반영한 뒤 전개한다.
        let p = bom("bp", "P", &[("A", "1"), ("B", "2")]);
        let a = bom("ba", "A", &[("B", "1")]);
        let b = bom("bb", "B", &[("M", "1")]);
        let catalog = vec![p.clone(), a, b];
        let mut ledger = Ledger {
            stock: HashMap::new(),
            incoming: HashMap::new(),
            committed: HashMap::new(),
        };
        let out = expand(
            &[PlanProduct {
                bom: p,
                quantity: "2".into(),
                routing_id: None,
            }],
            &catalog,
            &[],
            "S",
            "T",
            &mut ledger,
            false,
        )
        .unwrap();
        let subs = out.calculation["subassemblies"].as_array().unwrap();
        assert_eq!(subs[0]["itemId"], "A");
        assert_eq!(subs[0]["required"], "2");
        assert_eq!(subs[1]["itemId"], "B");
        assert_eq!(subs[1]["required"], "6");
        assert_eq!(out.calculation["materials"][0]["required"], "6");
        let order: Vec<_> = out
            .work
            .iter()
            .map(|w| (w.bom_id.as_str(), w.target_id.as_str()))
            .collect();
        assert_eq!(order, [("bb", "S"), ("ba", "S"), ("bp", "T")]);
    }

    #[test]
    fn cycle_is_rejected() {
        let p = bom("bp", "P", &[("A", "1")]);
        let a = bom("ba", "A", &[("P", "1")]);
        let mut ledger = Ledger {
            stock: HashMap::new(),
            incoming: HashMap::new(),
            committed: HashMap::new(),
        };
        let e = expand(
            &[PlanProduct {
                bom: p.clone(),
                quantity: "1".into(),
                routing_id: None,
            }],
            &[p, a],
            &[],
            "S",
            "S",
            &mut ledger,
            false,
        )
        .err()
        .unwrap();
        assert_eq!(e.code, "INVALID_PRODUCTION_PLAN");
    }
}
