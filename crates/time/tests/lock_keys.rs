#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `work-calendar org` 벡터(TS `hashtextextended(${"work-calendar:" + orgId}, 0)`)의 접두사와 변수를 Rust가
//! 같은 `format!`으로 `lock::xact_text`에 넘긴다. 키는 TS와 같은 SQL로 DB가 계산한다. `scripts/lock-inventory.mjs`가
//! Rust 호출을 `src/`에서만 찾으므로 이 대조는 `tests/`에 둔다.

use std::{fs, path::Path};

use serde_json::Value;

#[test]
fn work_calendar_lock_key_matches_ts_template() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let vectors: Vec<Value> = serde_json::from_str(
        &fs::read_to_string(root.join("../kernel/tests/fixtures/lock-vectors.json")).unwrap(),
    )
    .unwrap();
    let vector = vectors
        .iter()
        .find(|v| v["name"] == "work-calendar org")
        .unwrap();
    assert_eq!(vector["source"], "packages/server/attendance/schedule.ts");
    assert_eq!(vector["form"], "hashtextextended");
    assert_eq!(vector["template"], "\"work-calendar:\" + orgId");
    assert_eq!(
        vector["input"],
        "work-calendar:0a0b0c0d-0e0f-4a1b-8c2d-3e4f5a6b7c8d"
    );
    let source = fs::read_to_string(root.join("src/schedule.rs")).unwrap();
    let call = "lock::xact_text(tx, &format!(\"work-calendar:{org_id}\"))";
    assert_eq!(source.matches(call).count(), 1, "{call}");
}
