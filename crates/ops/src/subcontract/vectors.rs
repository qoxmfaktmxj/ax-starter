//! 외주 계약을 TS와 대조한다. 해시 입력은 `scripts/command-vectors.mjs`, 검증 오류는
//! `scripts/subcontract-zod-vectors.ts`가 채집한다.
#![allow(clippy::unwrap_used)]
use super::dto::{SubcontractCommand, SubcontractQuery};
use ax_kernel::{ApiProblem, command};
use serde_json::{Map, Value, json};

#[test]
fn subcontract_hashes_match_ts_vectors() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../kernel/tests/fixtures/command-vectors/subcontract.json"
    ))
    .unwrap();
    let mut count = 0;
    for op in fixture["operations"].as_array().unwrap() {
        let name = op["operation"].as_str().unwrap();
        for case in op["cases"].as_array().unwrap() {
            let cmd = SubcontractCommand::parse(&case["body"]).unwrap();
            let input = cmd.hash_input();
            assert_eq!(format!("subcontract.{}", cmd.name()), name);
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
    assert_eq!(count, 9);
}

fn compare(input: &Value, case: &Value, result: Result<Value, ApiProblem>) -> Option<String> {
    match (result, case.get("ok")) {
        (Ok(out), Some(ok)) => (command::stringify(&out) != command::stringify(ok))
            .then(|| format!("{input}: {out} != {ok}")),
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
fn subcontract_validation_matches_zod() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/subcontract-zod.json")).unwrap();
    let mut failures = Vec::new();
    for case in fixture["commands"].as_array().unwrap() {
        let r = SubcontractCommand::parse(&case["body"]).map(|c| c.hash_input());
        failures.extend(compare(&case["body"], case, r));
    }
    for case in fixture["queries"].as_array().unwrap() {
        let query = case["query"].as_str().filter(|s| !s.is_empty());
        let r = SubcontractQuery::parse(query).map(|q| {
            let mut out = Map::new();
            if let Some(org) = q.org_id {
                out.insert("orgId".into(), json!(org));
            }
            out.insert("page".into(), json!(q.page));
            Value::Object(out)
        });
        failures.extend(compare(&case["query"], case, r));
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
