//! 부적합 계약을 TS와 대조한다. 해시 입력은 `scripts/command-vectors.mjs`, 검증 오류는
//! `scripts/nonconformance-zod-vectors.ts`가 채집한다.
#![allow(clippy::unwrap_used)]
use super::nc_dto::NonconformanceCommand;
use ax_kernel::{ApiProblem, command, http::uuid_param};
use serde_json::Value;

#[test]
fn nonconformance_hashes_match_ts_vectors() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../kernel/tests/fixtures/command-vectors/manufacturing.json"
    ))
    .unwrap();
    let mut count = 0;
    for op in fixture["operations"].as_array().unwrap() {
        let name = op["operation"].as_str().unwrap();
        if !name.starts_with("manufacturing.nonconformance.") {
            continue;
        }
        for case in op["cases"].as_array().unwrap() {
            let cmd = NonconformanceCommand::parse(&case["body"]).unwrap();
            let input = cmd.hash_input();
            assert_eq!(format!("manufacturing.nonconformance.{}", cmd.name()), name);
            assert_eq!(
                command::stringify(&input),
                case["serialized"],
                "{name} {}",
                case["name"]
            );
            assert_eq!(command::digest(&input), case["sha256"]);
            count += 1;
        }
    }
    assert_eq!(count, 12);
}

fn compare(
    input: &Value,
    case: &Value,
    result: Result<Option<Value>, ApiProblem>,
) -> Option<String> {
    match (result, case.get("ok")) {
        (Ok(Some(hash)), Some(ok)) => (command::stringify(&hash) != command::stringify(ok))
            .then(|| format!("{input}: {hash} != {ok}")),
        (Ok(_), Some(_)) => None,
        (Ok(_), None) => Some(format!("{input}: Rust 통과, Zod {}", case["issues"])),
        (Err(problem), None) => {
            let details = problem.details.as_deref().cloned().unwrap_or(Value::Null);
            let issues = Value::from(problem.issues.as_deref().unwrap_or_default().to_vec());
            (problem.status.as_u16() != 422
                || details != case["details"]
                || issues != case["issues"])
                .then(|| format!("{input}:\n  rust {issues}\n  zod  {}", case["issues"]))
        }
        (Err(problem), Some(_)) => Some(format!("{input}: Zod 통과, Rust {problem:?}")),
    }
}

#[test]
fn nonconformance_validation_matches_zod() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/nonconformance-zod.json")).unwrap();
    let mut failures = Vec::new();
    for case in fixture["commands"].as_array().unwrap() {
        let r = NonconformanceCommand::parse(&case["body"]).map(|c| Some(c.hash_input()));
        failures.extend(compare(&case["body"], case, r));
    }
    for case in fixture["queries"].as_array().unwrap() {
        let query = case["query"].as_str().filter(|s| !s.is_empty());
        let r = uuid_param(query, "orgId").map(|_| None);
        failures.extend(compare(&case["query"], case, r));
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
