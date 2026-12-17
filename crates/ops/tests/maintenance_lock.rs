#![allow(clippy::unwrap_used)]
use serde_json::Value;

#[test]
fn maintenance_lock_matches_ts() {
    let vectors: Vec<Value> = serde_json::from_str(include_str!(
        "../../kernel/tests/fixtures/lock-vectors.json"
    ))
    .unwrap();
    let case = vectors
        .iter()
        .find(|v| v["name"] == "maintenance org")
        .unwrap();
    assert_eq!(case["source"], "packages/server/maintenance/service.ts");
    assert_eq!(
        case["input"],
        "maintenance:0a0b0c0d-0e0f-4a1b-8c2d-3e4f5a6b7c8d"
    );
    let source = include_str!("../src/maintenance/service.rs")
        .split_whitespace()
        .collect::<String>();
    assert!(source.contains(r#"lock::xact_text(tx,&format!("maintenance:{raw}"))"#));
}
