//! 조직개편안 상태 계산. TS `packages/core/reorganization.ts`와 `packages/contracts/reorganization.ts`의
//! `ReorganizationChange`, `OrgChartNode`, `ReorganizationDiffRow`.
//!
//! ID와 날짜는 TS처럼 문자열로 비교한다. 부서와 사원 ID는 DB의 소문자 UUID 문자열이고 변경 항목의 ID는 요청
//! 원문이다. 날짜는 `YYYY-MM-DD`라 문자열 비교가 날짜 비교와 같다. 맵은 JS `Map`처럼 넣은 순서를 지킨다.

use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
};

use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

// `ReorganizationChange`. 직렬화 키 순서가 Zod shape 순서(kind 먼저)와 같아 해시 입력에 그대로 쓴다.
// nullable 필드는 null로 직렬화한다. OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을
// 쓰지 않는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "kind", rename_all = "UPPERCASE")]
#[schema(as = ReorganizationChange)]
pub enum Change {
    #[serde(rename_all = "camelCase")]
    Create {
        #[schema(format = Uuid)]
        org_id: String,
        #[schema(pattern = r"^[A-Z0-9_-]{1,20}$")]
        code: String,
        #[schema(min_length = 1, max_length = 120)]
        name: String,
        #[schema(format = Uuid)]
        parent_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Rename {
        #[schema(format = Uuid)]
        org_id: String,
        #[schema(min_length = 1, max_length = 120)]
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    Move {
        #[schema(format = Uuid)]
        org_id: String,
        #[schema(format = Uuid)]
        parent_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Close {
        #[schema(format = Uuid)]
        org_id: String,
    },
    // orgId는 옮겨 갈 부서다.
    #[serde(rename_all = "camelCase")]
    Assign {
        #[schema(format = Uuid)]
        employee_id: String,
        #[schema(format = Uuid)]
        org_id: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "UPPERCASE")]
#[schema(as = ReorganizationChangeKind)]
pub enum ChangeKind {
    Create,
    Rename,
    Move,
    Close,
    Assign,
}

impl Change {
    /// 변경 대상 부서. ASSIGN은 옮겨 갈 부서다.
    pub fn org_id(&self) -> &str {
        match self {
            Self::Create { org_id, .. }
            | Self::Rename { org_id, .. }
            | Self::Move { org_id, .. }
            | Self::Close { org_id }
            | Self::Assign { org_id, .. } => org_id,
        }
    }

    pub fn kind(&self) -> ChangeKind {
        match self {
            Self::Create { .. } => ChangeKind::Create,
            Self::Rename { .. } => ChangeKind::Rename,
            Self::Move { .. } => ChangeKind::Move,
            Self::Close { .. } => ChangeKind::Close,
            Self::Assign { .. } => ChangeKind::Assign,
        }
    }

    fn key(&self) -> String {
        match self {
            Self::Assign { employee_id, .. } => format!("ASSIGN:{employee_id}"),
            Self::Create { org_id, .. } => format!("CREATE:{org_id}"),
            Self::Rename { org_id, .. } => format!("RENAME:{org_id}"),
            Self::Move { org_id, .. } => format!("MOVE:{org_id}"),
            Self::Close { org_id } => format!("CLOSE:{org_id}"),
        }
    }
}

/// 부서 한 개. TS `OrgUnit`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrgUnit {
    pub id: String,
    pub code: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub closed_on: Option<String>,
    pub manager_id: Option<String>,
}

/// 부서와 사원 소속. `members`는 사원 ID별 소속 부서 ID다. TS `OrgState`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OrgState {
    pub units: IndexMap<String, OrgUnit>,
    pub members: IndexMap<String, String>,
}

impl OrgState {
    /// TS `orgState(units, members)`. 같은 키는 처음 자리에 마지막 값이 남는다(JS `new Map`).
    pub fn new(
        units: impl IntoIterator<Item = OrgUnit>,
        members: impl IntoIterator<Item = (String, String)>,
    ) -> Self {
        Self {
            units: units
                .into_iter()
                .map(|unit| (unit.id.clone(), unit))
                .collect(),
            members: members.into_iter().collect(),
        }
    }
}

/// 적용할 때 저장하는 부서 변경 전 값(`hr_reorganization_changes.before_unit`). TS `OrgSnapshot`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrgSnapshot {
    pub name: String,
    pub parent_id: Option<String>,
    pub closed_on: Option<String>,
    pub manager_id: Option<String>,
}

/// 계정이 연결된 사원과 부서. TS `Linked`.
#[derive(Debug, Clone, Default)]
pub struct Linked {
    pub employees: HashSet<String>,
    pub orgs: HashSet<String>,
}

/// 개편안이 바꾸거나 참조하는 대상. TS `Footprint`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Footprint {
    pub targets: HashSet<String>,
    pub closes: HashSet<String>,
    pub refs: HashSet<String>,
}

// `OrgChartNode`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = OrgChartNode)]
pub struct ChartNode {
    #[schema(format = Uuid)]
    pub id: String,
    pub code: String,
    pub name: String,
    #[schema(format = Uuid)]
    pub parent_id: Option<String>,
    pub direct_count: usize,
    pub total_count: usize,
}

// `ReorganizationDiffRow`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ReorganizationDiffRow)]
pub struct DiffRow {
    pub kind: ChangeKind,
    pub target: String,
    pub before: String,
    pub after: String,
}

fn open<'a>(state: &'a OrgState, id: Option<&str>) -> Option<&'a OrgUnit> {
    id.and_then(|id| state.units.get(id))
        .filter(|unit| unit.closed_on.is_none())
}

/// TS `applyPlan`: 원본을 바꾸지 않고 변경을 차례로 적용한 상태.
pub fn apply_plan(state: &OrgState, changes: &[Change], effective_on: &str) -> OrgState {
    let mut next = state.clone();
    for change in changes {
        match change {
            Change::Create {
                org_id,
                code,
                name,
                parent_id,
            } => {
                next.units.insert(
                    org_id.clone(),
                    OrgUnit {
                        id: org_id.clone(),
                        code: code.clone(),
                        name: name.clone(),
                        parent_id: parent_id.clone(),
                        closed_on: None,
                        manager_id: None,
                    },
                );
            }
            Change::Assign {
                employee_id,
                org_id,
            } => {
                next.members.insert(employee_id.clone(), org_id.clone());
            }
            Change::Rename { org_id, name } => {
                if let Some(unit) = next.units.get_mut(org_id) {
                    unit.name = name.clone();
                }
            }
            Change::Move { org_id, parent_id } => {
                if let Some(unit) = next.units.get_mut(org_id) {
                    unit.parent_id = parent_id.clone();
                }
            }
            Change::Close { org_id } => {
                if let Some(unit) = next.units.get_mut(org_id) {
                    unit.closed_on = Some(effective_on.to_owned());
                    unit.manager_id = None;
                }
            }
        }
    }
    next
}

/// TS `revertPlan`: 적용한 개편안을 되돌린다. 사원 소속은 발령 이력으로 따로 되돌린다.
pub fn revert_plan<'s>(
    state: &OrgState,
    changes: &[Change],
    snapshot: impl Fn(&str) -> Option<&'s OrgSnapshot>,
) -> OrgState {
    let mut previous = state.clone();
    for change in changes.iter().rev() {
        match change {
            Change::Assign { .. } => continue,
            Change::Create { org_id, .. } => {
                previous.units.shift_remove(org_id);
                continue;
            }
            _ => {}
        }
        let (Some(unit), Some(before)) = (
            previous.units.get_mut(change.org_id()),
            snapshot(change.org_id()),
        ) else {
            continue;
        };
        match change {
            Change::Rename { .. } => unit.name = before.name.clone(),
            Change::Move { .. } => unit.parent_id = before.parent_id.clone(),
            Change::Close { .. } => {
                unit.closed_on = before.closed_on.clone();
                unit.manager_id = before.manager_id.clone();
            }
            _ => {}
        }
    }
    previous
}

/// TS `validatePlan`. 첫 단계(대상 확인)에서 문제가 있으면 그 문제만 돌려준다.
pub fn validate_plan(
    state: &OrgState,
    changes: &[Change],
    linked: &Linked,
    labels: &HashMap<String, String>,
) -> Vec<String> {
    let keys: HashSet<String> = changes.iter().map(Change::key).collect();
    if keys.len() != changes.len() {
        return vec!["같은 대상의 같은 변경을 한 개편안에 두 번 넣을 수 없습니다.".to_owned()];
    }
    let mut issues = Vec::new();
    let closing: IndexSet<&str> = changes
        .iter()
        .filter_map(|change| match change {
            Change::Close { org_id } => Some(org_id.as_str()),
            _ => None,
        })
        .collect();
    let after = apply_plan(state, changes, "9999-12-31");
    let name_of = |id: &str| -> String {
        after
            .units
            .get(id)
            .or_else(|| state.units.get(id))
            .map_or_else(|| id.to_owned(), |unit| unit.name.clone())
    };
    let mut codes: HashSet<&str> = state
        .units
        .values()
        .map(|unit| unit.code.as_str())
        .collect();
    for change in changes {
        match change {
            Change::Create { org_id, code, .. } => {
                if state.units.contains_key(org_id) || codes.contains(code.as_str()) {
                    issues.push(format!("이미 사용 중인 부서 코드입니다: {code}"));
                }
                codes.insert(code);
                continue;
            }
            Change::Assign {
                employee_id,
                org_id,
            } => {
                let label = labels.get(employee_id).unwrap_or(employee_id);
                match state.members.get(employee_id) {
                    None => issues.push(format!("이동할 사원을 찾을 수 없습니다: {label}")),
                    Some(current) if current == org_id => {
                        issues.push(format!("현재와 같은 부서로 이동할 수 없습니다: {label}"));
                    }
                    Some(_) => {}
                }
                if linked.employees.contains(employee_id)
                    || after.units.values().any(|unit| {
                        unit.closed_on.is_none()
                            && unit.manager_id.as_deref() == Some(employee_id.as_str())
                    })
                {
                    issues.push(format!(
                        "계정이 연결되었거나 조직 책임자인 사원은 개편안으로 이동할 수 없습니다: {label}"
                    ));
                }
                continue;
            }
            _ => {}
        }
        let Some(unit) = open(state, Some(change.org_id())) else {
            issues.push(format!(
                "변경할 부서를 찾을 수 없거나 이미 폐지되었습니다: {}",
                name_of(change.org_id())
            ));
            continue;
        };
        if closing.contains(unit.id.as_str()) && !matches!(change, Change::Close { .. }) {
            issues.push("폐지할 부서에는 다른 변경을 함께 넣을 수 없습니다.".to_owned());
        }
        match change {
            Change::Rename { name, .. } if unit.name == *name => {
                issues.push(format!("현재와 같은 부서 이름입니다: {}", unit.name));
            }
            Change::Move { parent_id, .. } if unit.parent_id == *parent_id => {
                issues.push(format!("현재와 같은 상위 부서입니다: {}", unit.name));
            }
            _ => {}
        }
    }
    if !issues.is_empty() {
        return issues;
    }

    for change in changes {
        let target = match change {
            Change::Close { .. } | Change::Rename { .. } => continue,
            Change::Assign { org_id, .. } => Some(org_id.as_str()),
            Change::Create { parent_id, .. } | Change::Move { parent_id, .. } => {
                parent_id.as_deref()
            }
        };
        if let Some(target) = target
            && open(&after, Some(target)).is_none()
        {
            issues.push(format!(
                "폐지되었거나 없는 부서로 지정할 수 없습니다: {}",
                name_of(target)
            ));
        }
        if matches!(change, Change::Assign { .. }) {
            continue;
        }
        let mut seen = HashSet::new();
        let mut id = Some(change.org_id());
        while let Some(current) = id {
            if !seen.insert(current) {
                issues.push(format!(
                    "부서 계층이 순환합니다: {}",
                    name_of(change.org_id())
                ));
                break;
            }
            id = after
                .units
                .get(current)
                .and_then(|unit| unit.parent_id.as_deref());
        }
    }
    for org_id in closing {
        let name = name_of(org_id);
        if after
            .units
            .values()
            .any(|unit| unit.closed_on.is_none() && unit.parent_id.as_deref() == Some(org_id))
        {
            issues.push(format!(
                "하위 부서가 남아 있는 부서는 폐지할 수 없습니다: {name}"
            ));
        }
        let remaining = after.members.values().filter(|id| *id == org_id).count();
        if remaining > 0 {
            issues.push(format!(
                "소속 사원이 남아 있는 부서는 폐지할 수 없습니다: {name} ({remaining}명)"
            ));
        }
        if linked.orgs.contains(org_id) {
            issues.push(format!("계정이 연결된 부서는 폐지할 수 없습니다: {name}"));
        }
    }
    issues
}

/// TS `footprint`. 빈 문자열 ID는 참조로 세지 않는다(JS 거짓 값).
pub fn footprint(state: &OrgState, changes: &[Change]) -> Footprint {
    let mut result = Footprint::default();
    let mut reference = |id: Option<&str>| {
        if let Some(id) = id.filter(|id| !id.is_empty()) {
            result.refs.insert(id.to_owned());
        }
    };
    let mut targets = Vec::new();
    let mut closes = Vec::new();
    for change in changes {
        if let Change::Assign {
            employee_id,
            org_id,
        } = change
        {
            targets.push(format!("employee:{employee_id}"));
            reference(Some(org_id));
            reference(state.members.get(employee_id).map(String::as_str));
            continue;
        }
        targets.push(change.org_id().to_owned());
        match change {
            Change::Close { org_id } => closes.push(org_id.clone()),
            Change::Create { parent_id, .. } => reference(parent_id.as_deref()),
            Change::Move { org_id, parent_id } => {
                reference(parent_id.as_deref());
                reference(
                    state
                        .units
                        .get(org_id)
                        .and_then(|unit| unit.parent_id.as_deref()),
                );
            }
            _ => {}
        }
    }
    result.targets.extend(targets);
    result.closes.extend(closes);
    result
}

/// TS `overlaps`: 같은 대상을 바꾸거나 한쪽이 폐지하는 부서를 다른 쪽이 참조한다.
pub fn overlaps(a: &Footprint, b: &Footprint) -> bool {
    let meets = |x: &HashSet<String>, y: &HashSet<String>| x.iter().any(|value| y.contains(value));
    meets(&a.targets, &b.targets) || meets(&a.closes, &b.refs) || meets(&b.closes, &a.refs)
}

/// TS `chartNodes`: 폐지하지 않은 부서를 코드 순(`localeCompare`)으로, 직속과 하위 포함 인원을 센다.
pub fn chart_nodes(state: &OrgState) -> Vec<ChartNode> {
    let mut units: Vec<&OrgUnit> = state
        .units
        .values()
        .filter(|unit| unit.closed_on.is_none())
        .collect();
    let mut direct: HashMap<&str, usize> = HashMap::new();
    for org_id in state.members.values() {
        *direct.entry(org_id.as_str()).or_default() += 1;
    }
    let mut total: HashMap<&str, usize> = HashMap::new();
    for unit in &units {
        let count = direct.get(unit.id.as_str()).copied().unwrap_or(0);
        let mut seen = HashSet::new();
        let mut id = Some(unit.id.as_str());
        while let Some(current) = id {
            if !seen.insert(current) {
                break;
            }
            *total.entry(current).or_default() += count;
            id = open(
                state,
                state
                    .units
                    .get(current)
                    .and_then(|unit| unit.parent_id.as_deref()),
            )
            .map(|unit| unit.id.as_str());
        }
    }
    units.sort_by(|a, b| locale_compare(&a.code, &b.code));
    units
        .into_iter()
        .map(|unit| ChartNode {
            id: unit.id.clone(),
            code: unit.code.clone(),
            name: unit.name.clone(),
            parent_id: open(state, unit.parent_id.as_deref()).map(|parent| parent.id.clone()),
            direct_count: direct.get(unit.id.as_str()).copied().unwrap_or(0),
            total_count: total.get(unit.id.as_str()).copied().unwrap_or(0),
        })
        .collect()
}

/// TS `diffRows`: 변경 전후 비교 행. `employees`는 사원 ID별 표시(`사번 이름`)다.
pub fn diff_rows(
    state: &OrgState,
    changes: &[Change],
    employees: &HashMap<String, String>,
) -> Vec<DiffRow> {
    let after = apply_plan(state, changes, "9999-12-31");
    let parent_name = |s: &OrgState, id: Option<&str>| match id {
        None => "최상위 부서".to_owned(),
        Some(id) => s
            .units
            .get(id)
            .map_or_else(|| id.to_owned(), |unit| unit.name.clone()),
    };
    changes
        .iter()
        .map(|change| {
            let row = |target: String, before: String, after: String| DiffRow {
                kind: change.kind(),
                target,
                before,
                after,
            };
            if let Change::Assign {
                employee_id,
                org_id,
            } = change
            {
                return row(
                    employees.get(employee_id).unwrap_or(employee_id).clone(),
                    parent_name(state, state.members.get(employee_id).map(String::as_str)),
                    parent_name(&after, Some(org_id)),
                );
            }
            let before = state.units.get(change.org_id());
            let target = after.units.get(change.org_id()).map_or_else(
                || change.org_id().to_owned(),
                |unit| format!("{} / {}", unit.code, unit.name),
            );
            match change {
                Change::Create {
                    code,
                    name,
                    parent_id,
                    ..
                } => row(
                    format!("{code} / {name}"),
                    "없음".to_owned(),
                    parent_name(&after, parent_id.as_deref()),
                ),
                Change::Rename { name, .. } => row(
                    before.map_or(target, |unit| format!("{} / {}", unit.code, unit.name)),
                    before.map(|unit| unit.name.clone()).unwrap_or_default(),
                    name.clone(),
                ),
                Change::Move { parent_id, .. } => row(
                    target,
                    parent_name(state, before.and_then(|unit| unit.parent_id.as_deref())),
                    parent_name(&after, parent_id.as_deref()),
                ),
                _ => row(target, "운영".to_owned(), "폐지".to_owned()),
            }
        })
        .collect()
}

/// ICU 기본 정렬(Node `en-US` `localeCompare`)의 ASCII 문장 부호와 숫자 1차 순서. 문자는 이 뒤에 대소문자 구분
/// 없이 a-z 순서이고 같으면 소문자가 앞선다(3차).
const ASCII_ORDER: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789";

fn primary(c: char) -> u32 {
    if c.is_ascii_alphabetic() {
        let letter = u32::from(c.to_ascii_lowercase()) - u32::from('a');
        return 100 + letter;
    }
    match ASCII_ORDER.find(c) {
        Some(index) => u32::try_from(index).unwrap_or(u32::MAX),
        // ASCII 밖 문자(한글 등)는 라틴 문자 뒤에 코드 포인트 순서로 둔다.
        None => 200 + u32::from(c),
    }
}

/// JS `a.localeCompare(b)`(Node `en-US`, ICU 기본 정렬). 부서 코드와 사번은 ASCII라 문장 부호, 숫자, 문자
/// 1차 순서와 대소문자 3차 순서만 따른다. 악센트 같은 2차 차이는 다루지 않는다.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    a.chars()
        .map(primary)
        .cmp(b.chars().map(primary))
        .then_with(|| {
            a.chars()
                .map(|c| c.is_ascii_uppercase())
                .cmp(b.chars().map(|c| c.is_ascii_uppercase()))
        })
}
