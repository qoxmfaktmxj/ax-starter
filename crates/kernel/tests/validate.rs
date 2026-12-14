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
