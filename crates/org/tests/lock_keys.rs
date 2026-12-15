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

/// `employee.batch bigint` 벡터(TS `sha256Key(\`${actor}:employee.batch:${requestId}\`)`)의 템플릿을 Rust가
/// 같은 순서의 `format!`으로 만들어 `lock::sha256_key`, `lock::xact_key`에 넘긴다. 키 값은 커널
/// `sha256_key_matches_ts_vectors`가 대조한다.
#[test]
fn employee_batch_lock_key_matches_ts_template() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let vectors: Vec<Value> = serde_json::from_str(
        &fs::read_to_string(root.join("../kernel/tests/fixtures/lock-vectors.json")).unwrap(),
    )
    .unwrap();
    let vector = vectors
        .iter()
        .find(|v| v["name"] == "employee.batch bigint")
        .unwrap();
    assert_eq!(vector["source"], "packages/server/employees/service.ts");
    assert_eq!(vector["form"], "bigint");
    assert_eq!(
        vector["template"],
        "${actor}:employee.batch:${request.requestId}"
    );
    let source = fs::read_to_string(root.join("src/employees/batch.rs")).unwrap();
    for call in [
        "lock::sha256_key(&format!(\n        \"{}:employee.batch:{}\",\n        actor.actor_id, request.request_id\n    ));",
        "lock::xact_key(tx, key).await?;",
    ] {
        assert_eq!(source.matches(call).count(), 1, "{call}");
    }
}

/// `recruiting hire` 벡터(TS `hashtextextended(${"recruiting:" + candidate.email}, 0)`)의 접두사와 변수를 Rust가
/// 같은 `format!`으로 `lock::xact_text`에 넘긴다. 키는 TS와 같은 SQL로 DB가 계산한다.
#[test]
fn recruiting_lock_key_matches_ts_template() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let vectors: Vec<Value> = serde_json::from_str(
        &fs::read_to_string(root.join("../kernel/tests/fixtures/lock-vectors.json")).unwrap(),
    )
    .unwrap();
    let vector = vectors
        .iter()
        .find(|v| v["name"] == "recruiting hire")
        .unwrap();
    assert_eq!(vector["source"], "packages/server/recruiting/service.ts");
    assert_eq!(vector["form"], "hashtextextended");
    assert_eq!(vector["template"], "\"recruiting:\" + candidate.email");
    assert_eq!(vector["input"], "recruiting:applicant@example.test");
    let source = fs::read_to_string(root.join("src/recruiting/service.rs")).unwrap();
    let call = "lock::xact_text(tx, &format!(\"recruiting:{}\", candidate.email))";
    assert_eq!(source.matches(call).count(), 1, "{call}");
}
