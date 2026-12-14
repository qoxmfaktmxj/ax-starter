#![allow(clippy::unwrap_used, clippy::expect_used)]

//! Better Auth 1.7.7 레이트리밋(`api/rate-limiter/index.mjs`)과 `getIP` 호환 시험.
//! 규칙표는 `pnpm exec tsx scripts/ratelimit-vectors.mjs`가 Better Auth를 직접 호출해 만든다.

use std::net::IpAddr;

use ax_auth::{
    ip,
    rate_limit::{self, RateKey, RetryAfter},
};
use axum::{
    body::to_bytes,
    http::{HeaderMap, HeaderValue, StatusCode},
    response::IntoResponse,
};
use serde_json::Value;

fn vectors() -> Value {
    serde_json::from_str(include_str!("fixtures/ratelimit-vectors.json")).unwrap()
}

fn key(ip: &str) -> RateKey {
    RateKey::new(Some(ip.parse().unwrap()))
}

#[test]
fn rules_match_better_auth_probes() {
    let v = vectors();
    assert_eq!(v["betterAuthVersion"], "1.7.7");
    let probes = v["probes"].as_array().unwrap();
    assert!(probes.len() >= 20);
    for (index, probe) in probes.iter().enumerate() {
        let path = format!("/api/auth{}", probe["path"].as_str().unwrap());
        let max = probe["max"].as_u64().unwrap();
        let window = probe["window"].as_u64().unwrap();
        // 시험마다 다른 IP를 써서 같은 프로세스의 다른 시험과 버킷을 나누지 않는다.
        let key = key(&format!("192.0.2.{}", index + 1));
        for n in 1..=max {
            assert_eq!(rate_limit::check(&key, &path), Ok(()), "{path} #{n}");
        }
        assert_eq!(
            rate_limit::check(&key, &path),
            Err(RetryAfter(window)),
            "{path} #{}",
            max + 1
        );
    }
}

#[test]
fn rust_rules_equal_the_project_table() {
    let cases = [
        ("/api/auth/sign-in/username", 30, 60),
        ("/api/auth/device/code", 12, 60),
        ("/api/auth/sign-in/social", 30, 60),
        ("/api/auth/device", 5, 300),
        ("/api/auth/get-session", 100, 60),
    ];
    for (index, (path, max, window)) in cases.into_iter().enumerate() {
        let key = key(&format!("192.0.2.{}", 100 + index));
        for _ in 0..max {
            assert_eq!(rate_limit::check(&key, path), Ok(()), "{path}");
        }
        assert_eq!(
            rate_limit::check(&key, path),
            Err(RetryAfter(window)),
            "{path}"
        );
    }
}

#[test]
fn buckets_are_per_ip_and_path_and_share_no_trusted_ip() {
    let path = "/api/auth/sign-in/username";
    let first = key("192.0.2.200");
    for _ in 0..30 {
        rate_limit::check(&first, path).unwrap();
    }
    assert!(rate_limit::check(&first, path).is_err());
    // 다른 IP, 다른 경로는 따로 센다.
    assert_eq!(rate_limit::check(&key("192.0.2.201"), path), Ok(()));
    assert_eq!(
        rate_limit::check(&first, "/api/auth/sign-in/social"),
        Ok(())
    );
    // 끝 슬래시는 같은 경로로 본다.
    assert!(rate_limit::check(&first, "/api/auth/sign-in/username/").is_err());
    // IP를 모르면 경로별 공용 버킷 하나를 쓴다.
    let unknown = RateKey::new(None);
    let shared = "/api/auth/device/approve";
    for _ in 0..100 {
        rate_limit::check(&unknown, shared).unwrap();
    }
    assert!(rate_limit::check(&RateKey::new(None), shared).is_err());
}

#[tokio::test]
async fn thirty_first_sign_in_gets_429_with_retry_after() {
    let key = key("192.0.2.250");
    let path = "/api/auth/sign-in/username";
    for _ in 0..30 {
        rate_limit::check(&key, path).unwrap();
    }
    let retry = rate_limit::check(&key, path).unwrap_err();
    let response = retry.into_response();
    let expected = &vectors()["response"];
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(response.headers()["x-retry-after"], "60");
    assert_eq!(
        response.headers()["content-type"],
        expected["contentType"].as_str().unwrap()
    );
    let body = to_bytes(response.into_body(), 1024).await.unwrap();
    assert_eq!(body, expected["body"].as_str().unwrap().as_bytes());
}

fn xff(values: &[&str]) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for value in values {
        headers.append("x-forwarded-for", HeaderValue::from_str(value).unwrap());
    }
    headers
}

fn parsed(text: &str) -> Option<IpAddr> {
    Some(text.parse().unwrap())
}

#[test]
fn client_ip_follows_better_auth_get_ip() {
    // 기본 신뢰 헤더는 x-forwarded-for 하나이고 값이 하나일 때만 믿는다.
    assert_eq!(ip::client_ip(&HeaderMap::new()), None);
    assert_eq!(ip::client_ip(&xff(&["203.0.113.5"])), parsed("203.0.113.5"));
    assert_eq!(
        ip::client_ip(&xff(&[" 203.0.113.5 "])),
        parsed("203.0.113.5")
    );
    assert_eq!(
        ip::client_ip(&xff(&[" , 203.0.113.5,"])),
        parsed("203.0.113.5")
    );
    assert_eq!(ip::client_ip(&xff(&["203.0.113.5, 198.51.100.1"])), None);
    assert_eq!(ip::client_ip(&xff(&["203.0.113.5", "198.51.100.1"])), None);
    assert_eq!(ip::client_ip(&xff(&[""])), None);
    assert_eq!(ip::client_ip(&xff(&["unknown"])), None);
    assert_eq!(ip::client_ip(&xff(&["010.0.0.1"])), None);
    // IPv4 매핑 주소는 IPv4로, IPv6는 /64로 줄인다.
    assert_eq!(
        ip::client_ip(&xff(&["::ffff:203.0.113.5"])),
        parsed("203.0.113.5")
    );
    assert_eq!(
        ip::client_ip(&xff(&["::ffff:cb00:7105"])),
        parsed("203.0.113.5")
    );
    // 16진 표기의 매핑 주소는 소문자 ffff일 때만 IPv4로 본다(Better Auth expandIPv6 비교).
    assert_eq!(ip::client_ip(&xff(&["::FFFF:cb00:7105"])), parsed("::"));
    assert_eq!(
        ip::client_ip(&xff(&["2001:db8:1:2:3:4:5:6"])),
        parsed("2001:db8:1:2::")
    );
    // Better Auth extractIPv4FromMapped: 7조각이고 여섯 번째가 ffff면 마지막 IPv4를 쓴다.
    assert_eq!(
        ip::client_ip(&xff(&["1:2:3:4:5:ffff:203.0.113.5"])),
        parsed("203.0.113.5")
    );
}
