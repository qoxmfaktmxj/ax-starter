//! TS 계약과 대조한다. 해시 입력은 `scripts/command-vectors.mjs sales`, 검증 오류는 `scripts/sales-zod-vectors.ts`가 채집한다.
#![allow(clippy::unwrap_used, clippy::expect_used)]
use crate::{dto::SalesCommand, tax_dto::TaxCommand};
use ax_kernel::command;
use serde_json::Value;

#[test]
fn hash_inputs_match_ts_vectors() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../kernel/tests/fixtures/command-vectors/sales.json"
    ))
    .unwrap();
    let mut count = 0;
    for op in fixture["operations"].as_array().unwrap() {
        let operation = op["operation"].as_str().unwrap();
        for case in op["cases"].as_array().unwrap() {
            let (name, input) = if operation.starts_with("sales.taxInvoice.") {
                let cmd = TaxCommand::parse(&case["body"])
                    .unwrap_or_else(|e| panic!("{} {}: {e:?}", operation, case["name"]));
                (format!("sales.taxInvoice.{}", cmd.name()), cmd.hash_input())
            } else {
                let cmd = SalesCommand::parse(&case["body"])
                    .unwrap_or_else(|e| panic!("{} {}: {e:?}", operation, case["name"]));
                (format!("sales.{}", cmd.name()), cmd.hash_input())
            };
            assert_eq!(name, operation, "{}", case["name"]);
            assert_eq!(
                command::stringify(&input),
                case["serialized"],
                "{operation} {}",
                case["name"]
            );
            assert_eq!(
                command::digest(&input),
                case["sha256"],
                "{operation} {}",
                case["name"]
            );
            count += 1;
        }
    }
    assert_eq!(count, 27);
}

fn compare(
    kind: &str,
    input: &Value,
    case: &Value,
    result: Result<Option<Value>, ax_kernel::ApiProblem>,
) -> Option<String> {
    match (result, case.get("ok")) {
        (Ok(Some(hash)), Some(ok)) => (command::stringify(&hash) != command::stringify(ok))
            .then(|| format!("{kind} {input}: hash {hash} != {ok}")),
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
    use crate::{
        dto::{ReturnQuery, SalesQuery},
        tax_dto::TaxQuery,
    };
    let fixture: Value =
        serde_json::from_str(include_str!("../tests/fixtures/sales-zod.json")).unwrap();
    let mut failures = Vec::new();
    for case in fixture["sales"].as_array().unwrap() {
        let r = SalesCommand::parse(&case["body"]).map(|c| Some(c.hash_input()));
        failures.extend(compare("sales", &case["body"], case, r));
    }
    for case in fixture["tax"].as_array().unwrap() {
        let r = TaxCommand::parse(&case["body"]).map(|c| Some(c.hash_input()));
        failures.extend(compare("tax", &case["body"], case, r));
    }
    let q = |c: &Value| c["query"].as_str().map(str::to_owned);
    for case in fixture["salesQuery"].as_array().unwrap() {
        let query = q(case);
        let r = SalesQuery::parse(query.as_deref().filter(|s| !s.is_empty())).map(|_| None);
        failures.extend(compare("salesQuery", &case["query"], case, r));
    }
    for case in fixture["taxQuery"].as_array().unwrap() {
        let query = q(case);
        let r = TaxQuery::parse(query.as_deref().filter(|s| !s.is_empty())).map(|_| None);
        failures.extend(compare("taxQuery", &case["query"], case, r));
    }
    for case in fixture["returnQuery"].as_array().unwrap() {
        let query = q(case);
        let r = ReturnQuery::parse(query.as_deref().filter(|s| !s.is_empty())).map(|_| None);
        failures.extend(compare("returnQuery", &case["query"], case, r));
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
