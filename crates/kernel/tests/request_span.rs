#![allow(clippy::unwrap_used, clippy::expect_used)]

//! 추적 span의 요청 ID. 다른 시험이 같은 callsite를 먼저 등록하면 span 관심 캐시가 경쟁하므로
//! 이 시험은 별도 바이너리로 둔다.

use std::sync::{Arc, Mutex};

use ax_kernel::layers;
use axum::{
    Router,
    body::Body,
    http::{Request, StatusCode},
    routing::get,
};
use tower::ServiceExt;

struct Capture(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Capture {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn panic_log_carries_the_request_id_in_span_and_event() {
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let writer = {
        let buffer = Arc::clone(&buffer);
        move || Capture(Arc::clone(&buffer))
    };
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .with_writer(writer)
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);
    let app = layers::standard(Router::new().route(
        "/panic/{id}",
        get(|| async {
            if true {
                panic!("test panic");
            }
            "unreachable"
        }),
    ));
    let response = app
        .oneshot(
            Request::get("/panic/private-id?code=private-code&state=private-state")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let id = response.headers()["x-request-id"].to_str().unwrap();
    let logs = String::from_utf8(buffer.lock().unwrap().clone()).unwrap();
    let panicked = logs
        .lines()
        .find(|line| line.contains("request_panicked"))
        .expect("패닉 로그가 필요합니다");
    assert!(panicked.contains(&format!("request_id={id}")), "{panicked}");
    assert!(panicked.contains("uri=/panic/{id}"));
    assert!(!logs.contains("private-"));
    assert!(
        panicked.contains(&format!("correlation_id={id}")),
        "{panicked}"
    );
}
