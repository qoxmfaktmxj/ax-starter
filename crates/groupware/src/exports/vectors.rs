//! 출력 요청 계약을 TS와 대조한다. `scripts/exports-zod-vectors.ts`가 Zod 결과와 요청 해시를 채집한다.
#![allow(clippy::unwrap_used)]
use super::dto::ExportRequest;
use ax_kernel::command;
use serde_json::Value;

#[test]
fn export_request_matches_zod() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/exports-zod.json")).unwrap();
    let cases = fixture["requests"].as_array().unwrap();
    assert!(cases.len() > 30);
    let mut failures = Vec::new();
    for case in cases {
        let body = &case["body"];
        match (ExportRequest::parse(body), case.get("ok")) {
            (Ok(request), Some(ok)) => {
                let stored = request.stored();
                if command::stringify(&stored) != command::stringify(ok) {
                    failures.push(format!("{body}: {stored} != {ok}"));
                }
                if command::digest(&request.hash_input()) != case["sha256"] {
                    failures.push(format!("{body}: hash"));
                }
            }
            (Ok(_), None) => failures.push(format!("{body}: Rust 통과, Zod {}", case["issues"])),
            (Err(problem), None) => {
                let details = problem.details.as_deref().cloned().unwrap_or(Value::Null);
                let issues = Value::from(problem.issues.as_deref().unwrap_or_default().to_vec());
                if problem.status.as_u16() != 422
                    || details != case["details"]
                    || issues != case["issues"]
                {
                    failures.push(format!(
                        "{body}:\n  rust {issues}\n  zod  {}",
                        case["issues"]
                    ));
                }
            }
            (Err(problem), Some(_)) => failures.push(format!("{body}: Zod 통과, Rust {problem:?}")),
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
