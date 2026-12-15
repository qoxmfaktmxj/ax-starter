#![allow(clippy::unwrap_used, clippy::expect_used)]

use ax_kernel::validate::Valid;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    routing::post,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;

#[derive(Deserialize, garde::Validate)]
struct Input {
    #[garde(length(chars, min = 1))]
    name: String,
}

async fn send(body: Value) -> (StatusCode, Vec<u8>) {
    let app = Router::new().route(
        "/input",
        post(|Valid(input): Valid<Input>| async move { input.name }),
    );
    let response = app
        .oneshot(
            Request::post("/input")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    (
        status,
        to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec(),
    )
}

#[tokio::test]
async fn valid_input_reaches_the_handler() {
    let (status, body) = send(json!({ "name": "홍길동" })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, "홍길동".as_bytes());
}

#[tokio::test]
async fn invalid_input_uses_ts_validation_shape() {
    let (status, body) = send(json!({ "name": "" })).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["code"], "VALIDATION");
    assert_eq!(body["message"], "입력값을 확인하세요");
    assert!(body["correlationId"].is_string());
    assert_eq!(body["details"]["formErrors"], json!([]));
    assert_eq!(
        body["details"]["fieldErrors"]["name"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(body["issues"][0]["path"], json!(["name"]));
    assert!(body["issues"][0]["message"].is_string());
}

async fn assert_field_issue(body: Value) {
    let (status, body) = send(body).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["code"], "VALIDATION");
    assert_eq!(body["message"], "입력값을 확인하세요");
    assert!(body["correlationId"].is_string());
    assert_eq!(body["details"]["formErrors"], json!([]));
    let messages = body["details"]["fieldErrors"]["name"].as_array().unwrap();
    assert_eq!(messages.len(), 1);
    assert!(messages[0].is_string());
    assert_eq!(body["issues"].as_array().unwrap().len(), 1);
    assert_eq!(body["issues"][0]["path"], json!(["name"]));
    assert_eq!(body["issues"][0]["message"], messages[0]);
}

#[tokio::test]
async fn missing_required_field_reports_the_field() {
    assert_field_issue(json!({})).await;
}

#[tokio::test]
async fn type_mismatch_reports_the_field() {
    assert_field_issue(json!({ "name": 1 })).await;
}

// 모듈 DTO 관례: snake_case 필드 + serde camelCase. garde 경로는 Valid가 lowerCamelCase로 바꾼다.
#[derive(Deserialize, garde::Validate)]
#[serde(rename_all = "camelCase")]
struct Order {
    #[garde(length(chars, min = 1))]
    order_title: String,
    #[garde(dive)]
    order_lines: Vec<OrderLine>,
}

#[derive(Deserialize, garde::Validate)]
#[serde(rename_all = "camelCase")]
struct OrderLine {
    #[garde(range(min = 1))]
    unit_price: i64,
    #[garde(dive)]
    tax_detail: TaxDetail,
}

#[derive(Deserialize, garde::Validate)]
#[serde(rename_all = "camelCase")]
struct TaxDetail {
    #[garde(length(chars, min = 1))]
    item_code: String,
}

async fn send_order(body: Value) -> (StatusCode, Value) {
    let app = Router::new().route(
        "/order",
        post(|Valid(order): Valid<Order>| async move { order.order_title }),
    );
    let response = app
        .oneshot(
            Request::post("/order")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// 중첩 객체와 배열 원소 안의 snake_case 필드도 Zod와 같은 camelCase 경로로 보고한다. 배열 인덱스는 숫자 그대로다.
#[tokio::test]
async fn nested_snake_case_fields_report_camel_case_paths() {
    let (status, body) = send_order(json!({
        "orderTitle": "",
        "orderLines": [
            { "unitPrice": 1, "taxDetail": { "itemCode": "A" } },
            { "unitPrice": 0, "taxDetail": { "itemCode": "" } }
        ]
    }))
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let mut issues: Vec<Value> = body["issues"]
        .as_array()
        .unwrap()
        .iter()
        .map(|issue| issue["path"].clone())
        .collect();
    issues.sort_by_key(Value::to_string);
    assert_eq!(
        issues,
        [
            json!(["orderLines", 1, "taxDetail", "itemCode"]),
            json!(["orderLines", 1, "unitPrice"]),
            json!(["orderTitle"]),
        ]
    );
    let mut keys: Vec<&str> = body["details"]["fieldErrors"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(keys, ["orderLines", "orderTitle"]);
    assert_eq!(
        body["details"]["fieldErrors"]["orderLines"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(body["details"]["formErrors"], json!([]));
    let mut top: Vec<&str> = body
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    top.sort_unstable();
    assert_eq!(
        top,
        ["code", "correlationId", "details", "issues", "message"]
    );
    assert_eq!(body["code"], "VALIDATION");
    assert_eq!(body["message"], "입력값을 확인하세요");
}

#[tokio::test]
async fn valid_nested_order_reaches_the_handler() {
    let (status, _) = send_order(json!({
        "orderTitle": "가상 발주",
        "orderLines": [{ "unitPrice": 1, "taxDetail": { "itemCode": "A" } }]
    }))
    .await;
    assert_eq!(status, StatusCode::OK);
}

// ---------- Zod 4 재현 함수(TS W 래퍼 경로) ----------
// 메시지는 Node 24, Zod 4에서 `safeParse(...).error.issues`로 잰 값이다(crates/ops projects가 HTTP로도 대조한다).

use ax_kernel::{
    ApiProblem,
    validate::{
        Fields, expect_object, is_email, is_iso_date, js_number, js_trim, pg_uuid, received,
    },
};
use serde_json::Map;

fn issues(problem: &ApiProblem) -> Vec<(Value, String)> {
    problem
        .issues
        .as_deref()
        .unwrap_or_default()
        .iter()
        .map(|issue| {
            (
                issue["path"].clone(),
                issue["message"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

#[test]
fn received_names_js_kinds() {
    assert_eq!(received(None), "undefined");
    for (value, kind) in [
        (json!(null), "null"),
        (json!(true), "boolean"),
        (json!(1.5), "number"),
        (json!("x"), "string"),
        (json!([]), "array"),
        (json!({}), "object"),
    ] {
        assert_eq!(received(Some(&value)), kind, "{value}");
    }
}

#[test]
fn expect_object_rejects_other_kinds_without_path() {
    assert!(expect_object(&json!({ "a": 1 })).is_ok());
    for (value, kind) in [
        (json!(null), "null"),
        (json!([]), "array"),
        (json!("x"), "string"),
    ] {
        let problem = expect_object(&value).unwrap_err();
        assert_eq!(problem.status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(problem.message, "입력값을 확인하세요");
        assert_eq!(
            issues(&problem),
            [(
                json!([]),
                format!("Invalid input: expected object, received {kind}")
            )]
        );
        assert_eq!(
            problem.details.as_deref().unwrap()["formErrors"],
            json!([format!("Invalid input: expected object, received {kind}")])
        );
    }
}

/// JS `trim`: U+FEFF와 U+00A0은 빼고 U+0085는 남긴다.
#[test]
fn js_trim_matches_string_prototype_trim() {
    assert_eq!(js_trim("\u{feff}\u{a0} 가 \t\n"), "가");
    assert_eq!(js_trim("\u{85}가\u{85}"), "\u{85}가\u{85}");
    assert_eq!(js_trim("\u{2009}x\u{3000}"), "x");
}

#[test]
fn is_iso_date_matches_zod_iso_date() {
    for date in ["2000-02-29", "0000-01-01", "2024-02-29", "9999-12-31"] {
        assert!(is_iso_date(date), "{date}");
    }
    for date in [
        "2100-02-29",
        "2026-13-01",
        "2026-04-31",
        "2026-00-10",
        "2026-01-00",
        "２０２６-01-01",
        "2026-1-01",
        "2026/01/01",
    ] {
        assert!(!is_iso_date(date), "{date}");
    }
}

/// JS `Number(string)`와 같은 값(NaN은 NaN끼리 비교할 수 없어 따로 본다).
#[test]
fn js_number_matches_js_number_coercion() {
    for (text, expected) in [
        ("", 0.0),
        ("  ", 0.0),
        (" 2 ", 2.0),
        ("+2", 2.0),
        ("-3", -3.0),
        ("0x10", 16.0),
        ("0B11", 3.0),
        ("0o17", 15.0),
        ("1e3", 1000.0),
        (".5", 0.5),
        ("5.", 5.0),
        ("\u{2009}2", 2.0),
        ("Infinity", f64::INFINITY),
        ("-Infinity", f64::NEG_INFINITY),
    ] {
        assert_eq!(js_number(text), expected, "{text:?}");
    }
    for text in ["abc", "-0x10", "0x", "1e", ".", "1_000", "infinity", "1 2"] {
        assert!(js_number(text).is_nan(), "{text:?}");
    }
}

/// JS `Number(value)`를 JSON 값에 적용한 결과(Node 24에서 잰 값).
#[test]
fn js_number_value_matches_js_number_of_json_values() {
    use ax_kernel::validate::js_number_value;
    for (value, expected) in [
        (json!(null), 0.0),
        (json!(true), 1.0),
        (json!(false), 0.0),
        (json!(2026), 2026.0),
        (json!(" 2026\n"), 2026.0),
        (json!([]), 0.0),
        (json!([2026]), 2026.0),
        (json!(["2026"]), 2026.0),
        (json!([[2026]]), 2026.0),
        (json!([null]), 0.0),
        (json!([[]]), 0.0),
    ] {
        assert_eq!(js_number_value(Some(&value)), expected, "{value}");
    }
    assert!(js_number_value(None).is_nan());
    for value in [
        json!({}),
        json!([true]),
        json!([{}]),
        json!([2026, 2027]),
        json!("x"),
    ] {
        assert!(js_number_value(Some(&value)).is_nan(), "{value}");
    }
}

/// Zod 4 길이 검사는 문자열 타입 오류 뒤에도 배열과 `length` 키가 있는 객체에 돈다(Node 24, Zod 4.6에서 잰 문구).
#[test]
fn length_checks_run_after_string_type_errors() {
    let body = object(&json!({
        "empty": [],
        "long": [0, 0, 0],
        "object": { "length": "x" },
        "fit": ["a"],
        "short": [],
        "odd": { "length": "4" },
        "exact": "abcd",
        "big": "abcde",
    }));
    let mut f = Fields::new(&body);
    assert_eq!(f.trimmed("empty", 1, 2), None);
    assert_eq!(f.sized("long", 1, 2), None);
    assert_eq!(f.sized("object", 1, 2), None);
    assert_eq!(f.sized("fit", 1, 2), None);
    assert_eq!(f.exact("short", 4), None);
    assert_eq!(f.exact("odd", 4), None);
    assert_eq!(f.exact("exact", 4), Some("abcd"));
    assert_eq!(f.exact("big", 4), None);
    let problem = f.finish(|| Some(())).unwrap_err();
    let expect = |key: &str, message: &str| (json!([key]), message.to_owned());
    assert_eq!(
        issues(&problem),
        [
            expect("empty", "Invalid input: expected string, received array"),
            expect("empty", "Too small: expected array to have >=1 items"),
            expect("long", "Invalid input: expected string, received array"),
            expect("long", "Too big: expected array to have <=2 items"),
            expect("object", "Invalid input: expected string, received object"),
            expect("object", "Too small: expected unknown to be >=1"),
            expect("object", "Too big: expected unknown to be <=2"),
            expect("fit", "Invalid input: expected string, received array"),
            expect("short", "Invalid input: expected string, received array"),
            expect("short", "Too small: expected array to have exactly 4 items"),
            expect("odd", "Invalid input: expected string, received object"),
            expect("odd", "Too small: expected unknown to be exactly 4"),
            expect(
                "big",
                "Too big: expected string to have exactly 4 characters"
            ),
        ]
    );
}

fn object(value: &Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

/// 중첩 경로 실패는 호출 순서 그대로 쌓이고 `fieldErrors`는 첫 구간 키로 묶인다.
#[test]
fn fail_path_keeps_nested_paths_in_call_order() {
    let body = object(&json!({ "ids": ["x"], "name": 1 }));
    let mut f = Fields::new(&body);
    f.fail_path(vec![json!("ids"), json!(0)], "Invalid UUID");
    assert!(f.string("name").is_none());
    let problem = f.finish(|| Some(())).unwrap_err();
    assert_eq!(
        issues(&problem),
        [
            (json!(["ids", 0]), "Invalid UUID".to_owned()),
            (
                json!(["name"]),
                "Invalid input: expected string, received number".to_owned()
            ),
        ]
    );
    assert_eq!(
        problem.details.as_deref().unwrap()["fieldErrors"]["ids"],
        json!(["Invalid UUID"])
    );
}

/// `z.number().int().positive()`와 `z.coerce.number().int().positive().max(n)`. Node 24, Zod 4.6에서 잰
/// 메시지: 안전 정수 범위가 먼저, >0이 그다음, max가 마지막이다. NaN, 무한대, 소수는 그 오류 하나다.
#[test]
fn positive_matches_zod_int_positive() {
    let body = object(&json!({
        "zero": 0, "huge": -1e20, "big": 1e20, "half": 1.5, "text": "1", "ok": 3
    }));
    let mut f = Fields::new(&body);
    assert!(f.positive("zero", None).is_none());
    assert!(f.positive("huge", None).is_none());
    assert!(f.positive("big", Some(100_000.0)).is_none());
    assert!(f.positive("half", None).is_none());
    assert!(f.positive("text", None).is_none());
    assert!(f.positive("missing", None).is_none());
    assert_eq!(f.positive("ok", Some(3.0)), Some(3));
    assert!(
        f.checked_positive("page", js_number(""), Some(100_000.0))
            .is_none()
    );
    assert!(f.checked_positive("page", js_number("x"), None).is_none());
    assert!(
        f.checked_positive("page", js_number("100001"), Some(100_000.0))
            .is_none()
    );
    assert_eq!(
        f.checked_positive("page", js_number(" 0x10 "), None),
        Some(16)
    );
    let problem = f.finish(|| Some(())).unwrap_err();
    let positive = "Too small: expected number to be >0".to_owned();
    assert_eq!(
        issues(&problem),
        [
            (json!(["zero"]), positive.clone()),
            (
                json!(["huge"]),
                "Too small: expected int to be >=-9007199254740991".to_owned()
            ),
            (json!(["huge"]), positive.clone()),
            (
                json!(["big"]),
                "Too big: expected int to be <=9007199254740991".to_owned()
            ),
            (
                json!(["big"]),
                "Too big: expected number to be <=100000".to_owned()
            ),
            (
                json!(["half"]),
                "Invalid input: expected int, received number".to_owned()
            ),
            (
                json!(["text"]),
                "Invalid input: expected number, received string".to_owned()
            ),
            (
                json!(["missing"]),
                "Invalid input: expected number, received undefined".to_owned()
            ),
            (json!(["page"]), positive),
            (
                json!(["page"]),
                "Invalid input: expected number, received NaN".to_owned()
            ),
            (
                json!(["page"]),
                "Too big: expected number to be <=100000".to_owned()
            ),
        ]
    );
}

/// 실패는 shape(호출) 순서로 모두 모이고, 성공하면 trim한 값과 원문을 돌려준다.
#[test]
fn fields_collect_zod_issues_in_shape_order() {
    let body = object(&json!({
        "id": "x", "name": "   ", "code": "01", "day": "2026-02-30",
        "kind": "C", "count": 1.5, "size": "1", "extra": 1
    }));
    let mut f = Fields::new(&body);
    assert!(f.uuid("id").is_none());
    assert!(f.trimmed("name", 1, 3).is_none());
    assert!(f.pattern("code", |v| v == "0", r"/^0$/").is_none());
    assert!(f.iso_date("day").is_none());
    assert!(f.one_of("kind", &["A", "B"]).is_none());
    assert!(f.int("count", 1.0, None).is_none());
    assert!(f.int("size", 1.0, None).is_none());
    assert!(f.string("missing").is_none());
    let problem = f.finish(|| Some(())).unwrap_err();
    assert_eq!(
        issues(&problem),
        [
            (json!(["id"]), "Invalid UUID".to_owned()),
            (
                json!(["name"]),
                "Too small: expected string to have >=1 characters".to_owned()
            ),
            (
                json!(["code"]),
                "Invalid string: must match pattern /^0$/".to_owned()
            ),
            (json!(["day"]), "Invalid ISO date".to_owned()),
            (
                json!(["kind"]),
                r#"Invalid option: expected one of "A"|"B""#.to_owned()
            ),
            (
                json!(["count"]),
                "Invalid input: expected int, received number".to_owned()
            ),
            (
                json!(["size"]),
                "Invalid input: expected number, received string".to_owned()
            ),
            (
                json!(["missing"]),
                "Invalid input: expected string, received undefined".to_owned()
            ),
        ]
    );

    let id = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
    let body = object(&json!({
        "id": id, "name": "\u{feff} 가나다 ", "kind": "B", "count": 3.0, "day": "2024-02-29"
    }));
    let mut f = Fields::new(&body);
    let (id_out, absent, name, kind, count, day) = (
        f.uuid("id"),
        f.optional_uuid("other"),
        f.trimmed("name", 1, 3),
        f.one_of("kind", &["A", "B"]),
        f.int("count", 1.0, Some(3.0)),
        f.iso_date("day"),
    );
    let out = f
        .finish(|| Some((id_out?, absent?, name?, kind?, count?, day?)))
        .unwrap();
    assert_eq!(
        out,
        (
            id.to_owned(),
            None,
            "가나다".to_owned(),
            "B",
            3,
            "2024-02-29".to_owned()
        )
    );
}

/// 문자열 길이는 Zod 4.6 `util.codePointLength`처럼 코드 포인트 수다(서로게이트 쌍도 1).
/// 기대값은 Node 24, Zod 4.6.6에서 쟀다(`output/task-3.6/zod-probe.log`).
#[test]
fn trimmed_counts_code_points() {
    let body = object(&json!({ "a": "😀".repeat(81), "b": "😀".repeat(80), "c": "😀😀" }));
    let mut f = Fields::new(&body);
    assert!(f.trimmed("a", 1, 80).is_none());
    assert_eq!(f.trimmed("b", 1, 80), Some("😀".repeat(80)));
    assert!(f.trimmed("c", 3, 80).is_none());
    let problem = f.finish(|| Some(())).unwrap_err();
    assert_eq!(
        issues(&problem),
        [
            (
                json!(["a"]),
                "Too big: expected string to have <=80 characters".to_owned()
            ),
            (
                json!(["c"]),
                "Too small: expected string to have >=3 characters".to_owned()
            )
        ]
    );
}

/// Zod 4 숫자 검사: NaN, 무한대, 소수는 그 오류 하나, 정수는 안전 범위와 min, max를 모두 본다.
#[test]
fn checked_int_matches_zod_number_checks() {
    let body = Map::new();
    let cases: Vec<(f64, Vec<&str>)> = vec![
        (
            f64::NAN,
            vec!["Invalid input: expected number, received NaN"],
        ),
        (
            f64::INFINITY,
            vec!["Invalid input: expected number, received Infinity"],
        ),
        (
            f64::NEG_INFINITY,
            vec!["Invalid input: expected number, received -Infinity"],
        ),
        (0.5, vec!["Invalid input: expected int, received number"]),
        (0.0, vec!["Too small: expected number to be >=1"]),
        (11.0, vec!["Too big: expected number to be <=10"]),
        (
            1e20,
            vec![
                "Too big: expected int to be <=9007199254740991",
                "Too big: expected number to be <=10",
            ],
        ),
        (
            -1e20,
            vec![
                "Too small: expected int to be >=-9007199254740991",
                "Too small: expected number to be >=1",
            ],
        ),
    ];
    for (value, expected) in cases {
        let mut f = Fields::new(&body);
        assert!(
            f.checked_int("n", value, 1.0, Some(10.0)).is_none(),
            "{value}"
        );
        let problem = f.finish(|| Some(())).unwrap_err();
        let expected: Vec<(Value, String)> = expected
            .into_iter()
            .map(|m| (json!(["n"]), m.to_owned()))
            .collect();
        assert_eq!(issues(&problem), expected, "{value}");
    }
    let mut f = Fields::new(&body);
    assert_eq!(f.checked_int("n", 10.0, 1.0, Some(10.0)), Some(10));
    assert_eq!(f.checked_int("n", js_number("0x2"), 1.0, None), Some(2));
    f.finish(|| Some(())).unwrap();
}

#[test]
fn strict_reports_unrecognized_keys_after_field_issues_in_js_key_order() {
    // Zod 4 `z.strictObject({ mode: z.enum(["portal", "work"]) })`. 기대값은 Node 24, Zod 4에서 잰 값이다
    // (packages/contracts/home.ts homeModeUpdate). JS 객체 키 순서는 배열 인덱스 키(오름차순)가 먼저다.
    let enum_message = r#"Invalid option: expected one of "portal"|"work""#;
    let cases: Vec<(Value, Vec<(Value, String)>)> = vec![
        (
            json!({ "mode": "portal", "actorId": "x" }),
            vec![(json!([]), r#"Unrecognized key: "actorId""#.to_owned())],
        ),
        (
            json!({ "mode": "x", "b": 1, "a": 2 }),
            vec![
                (json!(["mode"]), enum_message.to_owned()),
                (json!([]), r#"Unrecognized keys: "b", "a""#.to_owned()),
            ],
        ),
        (
            serde_json::from_str(r#"{"mode":"work","a\"b":1,"한":2}"#).unwrap(),
            vec![(json!([]), r#"Unrecognized keys: "a"b", "한""#.to_owned())],
        ),
        (
            serde_json::from_str(
                r#"{"mode":"work","1":1,"b":2,"0":3,"01":4,"4294967295":5,"4294967294":6}"#,
            )
            .unwrap(),
            vec![(
                json!([]),
                r#"Unrecognized keys: "0", "1", "4294967294", "b", "01", "4294967295""#.to_owned(),
            )],
        ),
    ];
    for (body, expected) in cases {
        let object = body.as_object().unwrap();
        let mut f = Fields::new(object);
        f.one_of("mode", &["portal", "work"]);
        f.strict(&["mode"]);
        let problem = f.finish(|| Some(())).unwrap_err();
        assert_eq!(issues(&problem), expected, "{body}");
    }
    let body = json!({ "mode": "work" });
    let mut f = Fields::new(body.as_object().unwrap());
    let mode = f.one_of("mode", &["portal", "work"]);
    f.strict(&["mode"]);
    assert_eq!(f.finish(|| mode).unwrap(), "work");
}

/// Zod는 `continue` 없는 실패(타입, enum, 정수 아님)가 있으면 refine을 건너뛴다. 형식, 길이, 범위,
/// 정의 밖 키 실패는 건너뛰게 하지 않는다. 하위 객체의 실패도 상위 refine을 건너뛰게 한다.
#[test]
fn aborted_tracks_zod_non_continuable_issues() {
    let body = object(&json!({
        "id": "x", "name": "", "day": "2024-02-30", "count": 0, "extra": 1, "pos": "가나다"
    }));
    let mut f = Fields::new(&body);
    f.uuid("id");
    f.trimmed("name", 1, 10);
    f.iso_date("day");
    f.int("count", 1.0, None);
    assert_eq!(f.sized("pos", 0, 2), None);
    f.strict(&["id", "name", "day", "count", "pos"]);
    assert!(f.failed() && !f.aborted());
    for (body, read) in [
        (json!({ "a": 1 }), "string"),
        (json!({ "a": "z" }), "enum"),
        (json!({ "a": 1.5 }), "int"),
        (json!({ "a": "1" }), "number"),
    ] {
        let body = object(&body);
        let mut f = Fields::new(&body);
        match read {
            "string" => drop(f.string("a")),
            "enum" => drop(f.one_of("a", &["x", "y"])),
            _ => drop(f.int("a", 0.0, None)),
        }
        assert!(f.aborted(), "{read}");
    }
    let inner_body = object(&json!({ "a": 1 }));
    let mut inner = Fields::new(&inner_body);
    inner.string("a");
    inner.fail_path(Vec::new(), "하위");
    let outer_body = Map::new();
    let mut outer = Fields::new(&outer_body);
    outer.nest(&[json!("list"), json!(0)], inner);
    assert!(outer.aborted());
    assert_eq!(
        issues(&outer.finish(|| Some(())).unwrap_err()),
        [
            (
                json!(["list", 0, "a"]),
                "Invalid input: expected string, received number".to_owned()
            ),
            (json!(["list", 0]), "하위".to_owned()),
        ]
    );
}

/// `z.string().min().max()`는 trim 없이 코드 포인트로 센다.
#[test]
fn sized_counts_untrimmed_code_points() {
    let body = object(&json!({ "a": " 😀 ", "b": "", "c": "😀".repeat(4) }));
    let mut f = Fields::new(&body);
    assert_eq!(f.sized("a", 1, 3), Some(" 😀 "));
    assert_eq!(f.sized("b", 1, 3), None);
    assert_eq!(f.sized("c", 1, 3), None);
    assert_eq!(
        issues(&f.finish(|| Some(())).unwrap_err()),
        [
            (
                json!(["b"]),
                "Too small: expected string to have >=1 characters".to_owned()
            ),
            (
                json!(["c"]),
                "Too big: expected string to have <=3 characters".to_owned()
            ),
        ]
    );
}

#[test]
fn pg_uuid_accepts_postgres_input_forms() {
    let id = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
    for text in [
        id,
        "A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11",
        "{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}",
        "a0eebc999c0b4ef8bb6d6bb9bd380a11",
        "a0ee-bc99-9c0b-4ef8-bb6d-6bb9-bd38-0a11",
        "{a0eebc99-9c0b4ef8-bb6d6bb9-bd380a11}",
    ] {
        assert_eq!(
            pg_uuid(text).map(|uuid| uuid.to_string()).as_deref(),
            Some(id),
            "{text}"
        );
    }
    for text in [
        "",
        "not-a-uuid",
        "urn:uuid:a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11-",
        "-a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        "a0eebc99--9c0b-4ef8-bb6d-6bb9bd380a11",
        "{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        " a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11",
        "a0eebc999c0b4ef8bb6d6bb9bd380a1",
    ] {
        assert_eq!(pg_uuid(text), None, "{text}");
    }
}

/// 기대값은 Node 24, Zod 4.6.6 `z.email().safeParse`로 잰 값이다(mail, 사원 일괄 저장, 인증이 함께 쓴다).
#[test]
fn is_email_matches_zod_regexes_email() {
    let cases = [
        ("a.b@c.de", true),
        ("a..b@c.de", false),
        (".a@c.de", false),
        ("a.@c.de", false),
        ("a'b@c.de", true),
        ("'a@c.de", true),
        ("a'@c.de", false),
        ("a+b@c-d.e.fg", true),
        ("a@-c.de", false),
        ("a@c.d", false),
        ("a@c.d1", false),
        ("A_B@X.COM", true),
        ("가@c.de", false),
        ("a@c..de", false),
        ("a@c.de ", false),
        ("a@b@c.de", false),
        ("@c.de", false),
        ("a@.de", false),
        ("a@c-.de", true),
        ("a@c.de.", false),
        ("a@c", false),
        ("a-@c.de", true),
        ("_@c.de", true),
        ("a@c_d.de", false),
        ("a@1c.de", true),
        ("a@c.d-e", false),
        ("a@c.de1x", false),
        ("a@C.DE", true),
        ("a.b.c@d.e.f.gh", true),
        ("a.'b@c.de", true),
        ("a@xn--c.de", true),
        ("a@c.-de", false),
        ("a'.b@c.de", true),
        ("a%b@c.de", false),
        ("partner@partner.example.test", true),
        ("a@b.co", true),
        ("user.name+tag@sub.example.co", true),
        ("a.-@b.co", true),
        ("-@b.co", true),
        ("a@1.co", true),
        ("a@b", false),
        ("a@b.c", false),
        ("a@@b.co", false),
        (" a@b.co", false),
        ("", false),
    ];
    for (value, expected) in cases {
        assert_eq!(is_email(value), expected, "{value}");
    }
}
