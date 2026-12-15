#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `scripts/lock-vectors.mjs`가 TS `hashtextextended('<상수>', 0)`에서 꺼낸 문자열을 Rust도 같은 글자로
//! `lock::xact_text`에 넘긴다(키는 TS와 같은 SQL로 DB가 계산한다). `scripts/lock-inventory.mjs`가 Rust 호출을
//! `src/`에서만 찾으므로 이 대조는 `tests/`에 둔다.

use std::{fs, path::Path};

use serde_json::Value;

#[test]
fn text_lock_keys_match_ts_vectors() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let vectors: Vec<Value> = serde_json::from_str(
        &fs::read_to_string(root.join("../kernel/tests/fixtures/lock-vectors.json")).unwrap(),
    )
    .unwrap();
    for (ts, rust) in [
        (
            "packages/server/org-master/service.ts",
            "src/org_master/service.rs",
        ),
        (
            "packages/server/org-master/corporations.ts",
            "src/org_master/corporations.rs",
        ),
        (
            "packages/server/org-master/reorganization.ts",
            "src/reorganization/mod.rs",
        ),
    ] {
        let vector = vectors.iter().find(|v| v["source"] == ts).unwrap();
        assert_eq!(vector["form"], "hashtextextended");
        let call = format!(
            "lock::xact_text(tx, \"{}\")",
            vector["input"].as_str().unwrap()
        );
        let source = fs::read_to_string(root.join(rust)).unwrap();
        assert_eq!(source.matches(&call).count(), 1, "{rust}: {call}");
    }
}
