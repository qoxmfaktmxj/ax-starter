#![allow(clippy::unwrap_used)]
//! TS 예산 잠금의 원문과 Rust 호출에 쓰이는 사원, 정책, 기간 순서를 맞춘다.
use serde_json::Value;

#[test]
fn benefit_budget_matches_ts_lock() {
    let cases: Vec<Value> = serde_json::from_str(include_str!(
        "../../kernel/tests/fixtures/lock-vectors.json"
    ))
    .unwrap();
    let case = cases
        .iter()
        .find(|v| v["name"] == "benefits budget")
        .unwrap();
    assert_eq!(case["source"], "packages/server/benefits/service.ts");
    assert_eq!(case["form"], "hashtextextended");
    assert_eq!(
        case["input"],
        "benefits.budget/3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b/0f0e0d0c-0b0a-4908-8706-050403020100/2026-12"
    );
    let source = include_str!("../src/benefits/service.rs")
        .split_whitespace()
        .collect::<String>();
    assert!(source.contains(
        r#"lock::xact_text(&muttx,&format!("benefits.budget/{employee_id}/{policy_id}/{period}")"#
    ));
}
