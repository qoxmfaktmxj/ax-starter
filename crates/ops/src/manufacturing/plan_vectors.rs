//! TS 계약과 대조한다. 해시 입력은 `scripts/command-vectors.mjs`, 검증 오류는
//! `scripts/planning-lot-zod-vectors.ts`가 채집한다.
#![allow(clippy::unwrap_used)]
use super::{
    lot_dto::{LotCommand, options_query},
    plan_dto::PlanningCommand,
};
use ax_kernel::{ApiProblem, command};
use serde_json::Value;

#[test]
fn plan_and_lot_hashes_match_ts_vectors() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../kernel/tests/fixtures/command-vectors/manufacturing.json"
    ))
    .unwrap();
    let mut count = 0;
    for op in fixture["operations"].as_array().unwrap() {
        let name = op["operation"].as_str().unwrap();
        for case in op["cases"].as_array().unwrap() {
            let (operation, input) = if name.starts_with("manufacturing.plan.") {
                let cmd = PlanningCommand::parse(&case["body"]).unwrap();
                (
                    format!("manufacturing.plan.{}", cmd.name()),
                    cmd.hash_input(),
                )
            } else if name == "manufacturing.lot.open" {
                let cmd = LotCommand::parse(&case["body"]).unwrap();
                ("manufacturing.lot.open".to_owned(), cmd.hash_input())
            } else {
                continue;
            };
            assert_eq!(operation, name);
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
    assert_eq!(count, 11);
}

fn compare(
    kind: &str,
    input: &Value,
    case: &Value,
    result: Result<Option<Value>, ApiProblem>,
) -> Option<String> {
    match (result, case.get("ok")) {
        (Ok(Some(hash)), Some(ok)) => (command::stringify(&hash) != command::stringify(ok))
            .then(|| format!("{kind} {input}: {hash} != {ok}")),
        (Ok(_), Some(_)) => None,
        (Ok(_), None) => Some(format!("{kind} {input}: Rust 통과, Zod {}", case["issues"])),
        (Err(problem), None) => {
            let details = problem.details.as_deref().cloned().unwrap_or(Value::Null);
            let issues = Value::from(problem.issues.as_deref().unwrap_or_default().to_vec());
            (problem.status.as_u16() != 422
                || details != case["details"]
                || issues != case["issues"])
                .then(|| {
                    format!(
                        "{kind} {input}:\n  rust {issues}\n  zod  {}",
                        case["issues"]
                    )
                })
        }
        (Err(problem), Some(_)) => Some(format!("{kind} {input}: Zod 통과, Rust {problem:?}")),
    }
}

#[test]
fn validation_errors_match_zod() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/planning-lot-zod.json")).unwrap();
    let mut failures = Vec::new();
    for case in fixture["plans"].as_array().unwrap() {
        let r = PlanningCommand::parse(&case["body"]).map(|c| Some(c.hash_input()));
        failures.extend(compare("plan", &case["body"], case, r));
    }
    for case in fixture["lots"].as_array().unwrap() {
        let r = LotCommand::parse(&case["body"]).map(|c| Some(c.hash_input()));
        failures.extend(compare("lot", &case["body"], case, r));
    }
    for case in fixture["options"].as_array().unwrap() {
        let query = case["query"].as_str().filter(|s| !s.is_empty());
        let r = options_query(query).map(|_| None);
        failures.extend(compare("options", &case["query"], case, r));
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
