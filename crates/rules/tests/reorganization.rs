#![allow(clippy::unwrap_used, clippy::expect_used)]

//! TS `tests/unit/reorganization.test.ts`의 입력과 기대값을 옮겼다.

use std::collections::{HashMap, HashSet};

use ax_rules::reorganization::{
    Change, ChangeKind, DiffRow, Linked, OrgSnapshot, OrgState, OrgUnit, apply_plan, chart_nodes,
    diff_rows, footprint, locale_compare, overlaps, revert_plan, validate_plan,
};

fn id(n: u32) -> String {
    format!("00000000-0000-4000-8000-{n:012}")
}

fn unit(id: &str, code: &str, parent_id: Option<&str>) -> OrgUnit {
    OrgUnit {
        id: id.to_owned(),
        code: code.to_owned(),
        name: format!("{code} 부서"),
        parent_id: parent_id.map(str::to_owned),
        closed_on: None,
        manager_id: None,
    }
}

struct Ids {
    root: String,
    sales: String,
    ops: String,
    team: String,
    created: String,
    e1: String,
    e2: String,
    e3: String,
}

fn ids() -> Ids {
    Ids {
        root: id(1),
        sales: id(2),
        ops: id(3),
        team: id(4),
        created: id(5),
        e1: id(11),
        e2: id(12),
        e3: id(13),
    }
}

fn base(i: &Ids) -> OrgState {
    OrgState::new(
        [
            unit(&i.root, "ROOT", None),
            unit(&i.sales, "SALES", Some(&i.root)),
            unit(&i.ops, "OPS", Some(&i.root)),
            unit(&i.team, "TEAM", Some(&i.sales)),
        ],
        [
            (i.e1.clone(), i.sales.clone()),
            (i.e2.clone(), i.sales.clone()),
            (i.e3.clone(), i.team.clone()),
        ],
    )
}

const DAY: &str = "2099-01-01";

fn create(org_id: &str, code: &str, name: &str, parent_id: Option<&str>) -> Change {
    Change::Create {
        org_id: org_id.to_owned(),
        code: code.to_owned(),
        name: name.to_owned(),
        parent_id: parent_id.map(str::to_owned),
    }
}
fn rename(org_id: &str, name: &str) -> Change {
    Change::Rename {
        org_id: org_id.to_owned(),
        name: name.to_owned(),
    }
}
fn move_to(org_id: &str, parent_id: Option<&str>) -> Change {
    Change::Move {
        org_id: org_id.to_owned(),
        parent_id: parent_id.map(str::to_owned),
    }
}
fn close(org_id: &str) -> Change {
    Change::Close {
        org_id: org_id.to_owned(),
    }
}
fn assign(employee_id: &str, org_id: &str) -> Change {
    Change::Assign {
        employee_id: employee_id.to_owned(),
        org_id: org_id.to_owned(),
    }
}

fn no_links() -> Linked {
    Linked::default()
}
fn no_labels() -> HashMap<String, String> {
    HashMap::new()
}

#[test]
fn applies_create_rename_move_close_assign_without_touching_the_source() {
    let i = ids();
    let state = base(&i);
    let plan = vec![
        create(&i.created, "NEW", "신설팀", Some(&i.ops)),
        rename(&i.ops, "운영본부"),
        move_to(&i.team, Some(&i.created)),
        assign(&i.e1, &i.created),
        assign(&i.e2, &i.ops),
        close(&i.sales),
    ];
    assert!(validate_plan(&state, &plan, &no_links(), &no_labels()).is_empty());
    let next = apply_plan(&state, &plan, DAY);
    let created = &next.units[&i.created];
    assert_eq!(
        (created.parent_id.as_deref(), created.name.as_str()),
        (Some(i.ops.as_str()), "신설팀")
    );
    assert_eq!(next.units[&i.ops].name, "운영본부");
    assert_eq!(
        next.units[&i.team].parent_id.as_deref(),
        Some(i.created.as_str())
    );
    assert_eq!(next.units[&i.sales].closed_on.as_deref(), Some(DAY));
    assert_eq!(next.members[&i.e1], i.created);
    assert!(!state.units.contains_key(&i.created));
    assert_eq!(state.members[&i.e1], i.sales);

    let nodes = chart_nodes(&next);
    assert_eq!(
        nodes.iter().map(|n| n.code.as_str()).collect::<Vec<_>>(),
        ["NEW", "OPS", "ROOT", "TEAM"]
    );
    let created_node = nodes.iter().find(|n| n.id == i.created).unwrap();
    assert_eq!(
        (created_node.direct_count, created_node.total_count),
        (1, 2)
    );
    assert_eq!(
        nodes.iter().find(|n| n.id == i.root).unwrap().total_count,
        3
    );

    let snapshots: HashMap<String, OrgSnapshot> = state
        .units
        .values()
        .map(|u| {
            (
                u.id.clone(),
                OrgSnapshot {
                    name: u.name.clone(),
                    parent_id: u.parent_id.clone(),
                    closed_on: u.closed_on.clone(),
                    manager_id: u.manager_id.clone(),
                },
            )
        })
        .collect();
    let reverted = revert_plan(&next, &plan, |org_id| snapshots.get(org_id));
    let shape = |state: &OrgState| {
        chart_nodes(state)
            .into_iter()
            .map(|n| (n.code, n.name, n.parent_id))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        shape(&reverted),
        shape(&OrgState::new(state.units.values().cloned(), []))
    );
}

#[test]
fn rejects_cycles_occupied_closures_duplicate_codes_and_linked_employees() {
    let i = ids();
    let state = base(&i);
    let check = |changes: Vec<Change>, linked: &Linked, labels: &HashMap<String, String>| {
        validate_plan(&state, &changes, linked, labels)
    };
    assert_eq!(
        check(
            vec![move_to(&i.sales, Some(&i.team))],
            &no_links(),
            &no_labels()
        ),
        ["부서 계층이 순환합니다: SALES 부서"]
    );
    assert_eq!(
        check(vec![close(&i.sales)], &no_links(), &no_labels()),
        [
            "하위 부서가 남아 있는 부서는 폐지할 수 없습니다: SALES 부서",
            "소속 사원이 남아 있는 부서는 폐지할 수 없습니다: SALES 부서 (2명)",
        ]
    );
    assert_eq!(
        check(
            vec![
                create(&i.created, "OPS", "중복", None),
                rename(&i.team, "TEAM 부서"),
            ],
            &no_links(),
            &no_labels()
        ),
        [
            "이미 사용 중인 부서 코드입니다: OPS",
            "현재와 같은 부서 이름입니다: TEAM 부서",
        ]
    );
    assert_eq!(
        check(
            vec![assign(&i.e1, &i.ops), assign(&i.e1, &i.root)],
            &no_links(),
            &no_labels()
        ),
        ["같은 대상의 같은 변경을 한 개편안에 두 번 넣을 수 없습니다."]
    );
    let linked_e1 = Linked {
        employees: HashSet::from([i.e1.clone()]),
        orgs: HashSet::new(),
    };
    assert_eq!(
        check(
            vec![assign(&i.e1, &i.ops)],
            &linked_e1,
            &HashMap::from([(i.e1.clone(), "e1".to_owned())])
        ),
        ["계정이 연결되었거나 조직 책임자인 사원은 개편안으로 이동할 수 없습니다: e1"]
    );
    let closed = apply_plan(&state, &[close(&i.ops)], "2098-01-01");
    assert_eq!(
        validate_plan(&closed, &[assign(&i.e1, &i.ops)], &no_links(), &no_labels()),
        ["폐지되었거나 없는 부서로 지정할 수 없습니다: OPS 부서"]
    );
    let linked_ops = Linked {
        employees: HashSet::new(),
        orgs: HashSet::from([i.ops.clone()]),
    };
    assert_eq!(
        check(vec![close(&i.ops)], &linked_ops, &no_labels()),
        ["계정이 연결된 부서는 폐지할 수 없습니다: OPS 부서"]
    );
}

#[test]
fn overlaps_on_same_target_or_referenced_closure() {
    let i = ids();
    let state = base(&i);
    let rename_ops = footprint(&state, &[rename(&i.ops, "가")]);
    let move_ops = footprint(&state, &[move_to(&i.ops, None)]);
    let assign_e3 = footprint(&state, &[assign(&i.e3, &i.ops)]);
    let move_team = footprint(&state, &[move_to(&i.team, Some(&i.ops))]);
    let close_ops = footprint(&state, &[close(&i.ops)]);
    let other = footprint(&state, &[rename(&i.root, "본사")]);
    assert!(overlaps(&rename_ops, &move_ops));
    assert!(overlaps(&assign_e3, &close_ops));
    assert!(overlaps(&move_team, &close_ops));
    assert!(!overlaps(&rename_ops, &other));
}

#[test]
fn diff_rows_use_department_names_and_employee_labels() {
    let i = ids();
    let state = base(&i);
    let rows = diff_rows(
        &state,
        &[
            create(&i.created, "NEW", "신설팀", None),
            move_to(&i.team, Some(&i.created)),
            assign(&i.e1, &i.ops),
            close(&i.ops),
        ],
        &HashMap::from([(i.e1.clone(), "E001 가상사원".to_owned())]),
    );
    let row = |kind, target: &str, before: &str, after: &str| DiffRow {
        kind,
        target: target.to_owned(),
        before: before.to_owned(),
        after: after.to_owned(),
    };
    assert_eq!(
        rows,
        [
            row(ChangeKind::Create, "NEW / 신설팀", "없음", "최상위 부서"),
            row(ChangeKind::Move, "TEAM / TEAM 부서", "SALES 부서", "신설팀"),
            row(
                ChangeKind::Assign,
                "E001 가상사원",
                "SALES 부서",
                "OPS 부서"
            ),
            row(ChangeKind::Close, "OPS / OPS 부서", "운영", "폐지"),
        ]
    );
}

// 아래는 TS 단위 시험에 없는 경계다. 기대값은 TS 함수의 규칙과 Node(en-US) 출력이다.

#[test]
fn rename_diff_uses_the_name_before_the_plan() {
    let i = ids();
    let state = base(&i);
    let rows = diff_rows(
        &state,
        &[rename(&i.ops, "운영본부"), move_to(&i.ops, None)],
        &no_labels(),
    );
    assert_eq!(rows[0].target, "OPS / OPS 부서");
    assert_eq!(
        (rows[0].before.as_str(), rows[0].after.as_str()),
        ("OPS 부서", "운영본부")
    );
    assert_eq!(rows[1].target, "OPS / 운영본부");
    assert_eq!(
        (rows[1].before.as_str(), rows[1].after.as_str()),
        ("ROOT 부서", "최상위 부서")
    );
}

#[test]
fn change_json_keeps_zod_key_order_and_nulls() {
    let i = ids();
    let value = serde_json::to_string(&create(&i.created, "NEW", "신설팀", None)).unwrap();
    assert_eq!(
        value,
        format!(
            r#"{{"kind":"CREATE","orgId":"{}","code":"NEW","name":"신설팀","parentId":null}}"#,
            i.created
        )
    );
    let parsed: Change =
        serde_json::from_str(r#"{"orgId":"x","kind":"MOVE","parentId":null}"#).unwrap();
    assert_eq!(parsed, move_to("x", None));
}

#[test]
fn locale_compare_matches_node_en_us_order() {
    let mut words = vec![
        "APIRG-R", "APIRG-A", "APIRG_B", "APIRG-10", "APIRG-9", "apirg-a", "ApIrG-a", "A1", "a1",
        "A-1", "A_1", "A.1", "A 1", "AB", "Ab", "aB", "ab", "ZZ", "가나", "가", "B가", "9Z", "HQ",
        "SALES", "OPS", "ROOT", "TEAM", "NEW", "E-01", "E01", "E_01",
    ];
    words.sort_by(|a, b| locale_compare(a, b));
    // `[...words].sort((a, b) => a.localeCompare(b, "en-US"))`
    assert_eq!(
        words,
        [
            "9Z", "A 1", "A_1", "A-1", "A.1", "a1", "A1", "ab", "aB", "Ab", "AB", "APIRG_B",
            "APIRG-10", "APIRG-9", "apirg-a", "ApIrG-a", "APIRG-A", "APIRG-R", "B가", "E_01",
            "E-01", "E01", "HQ", "NEW", "OPS", "ROOT", "SALES", "TEAM", "ZZ", "가", "가나",
        ]
    );
}
