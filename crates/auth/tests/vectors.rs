#![allow(clippy::unwrap_used, clippy::expect_used)]

//! Better Auth 1.7.7과의 호환 시험. 벡터는 `node scripts/auth-vectors.mjs`가 만든다.

use ax_auth::{cookie, password};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vectors {
    secret: String,
    other_secret: String,
    cookies: Vec<Captured>,
    cookie_cases: CookieCases,
    passwords: Vec<PasswordVector>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Captured {
    kind: String,
    raw_value: String,
    value: String,
}

#[derive(Deserialize)]
struct CookieCases {
    sign: Vec<SignCase>,
    verify: Vec<VerifyCase>,
}

#[derive(Deserialize)]
struct SignCase {
    value: String,
    raw: String,
}

#[derive(Deserialize)]
struct VerifyCase {
    label: String,
    raw: String,
    value: Option<String>,
}

#[derive(Deserialize)]
struct PasswordVector {
    label: String,
    password: String,
    nfkc: Option<String>,
    hash: String,
}

fn vectors() -> Vectors {
    serde_json::from_str(include_str!("fixtures/auth-vectors.json")).unwrap()
}

#[test]
fn sign_matches_captured_next_cookies() {
    let v = vectors();
    assert_eq!(v.cookies.len(), 4);
    for c in &v.cookies {
        assert_eq!(cookie::sign(&c.value, &v.secret), c.raw_value, "{}", c.kind);
    }
}

#[test]
fn verify_accepts_captured_next_cookies() {
    let v = vectors();
    let secrets = vec![v.secret.clone()];
    for c in &v.cookies {
        assert_eq!(
            cookie::verify(&c.raw_value, &secrets).as_deref(),
            Some(c.value.as_str()),
            "{}",
            c.kind
        );
    }
}

#[test]
fn verify_rejects_tampered_captured_cookies() {
    let v = vectors();
    let secrets = vec![v.secret.clone()];
    for c in &v.cookies {
        let mut tampered = c.raw_value.clone().into_bytes();
        tampered[0] = if tampered[0] == b'A' { b'B' } else { b'A' };
        let tampered = String::from_utf8(tampered).unwrap();
        assert_eq!(cookie::verify(&tampered, &secrets), None, "{}", c.kind);
        let wrong = vec![v.other_secret.clone()];
        assert_eq!(cookie::verify(&c.raw_value, &wrong), None, "{}", c.kind);
    }
}

#[test]
fn sign_matches_better_call_cases() {
    let v = vectors();
    for case in &v.cookie_cases.sign {
        assert_eq!(
            cookie::sign(&case.value, &v.secret),
            case.raw,
            "{:?}",
            case.value
        );
    }
}

#[test]
fn verify_matches_better_call_cases() {
    let v = vectors();
    let secrets = vec![v.secret.clone()];
    for case in &v.cookie_cases.verify {
        assert_eq!(
            cookie::verify(&case.raw, &secrets),
            case.value,
            "{}",
            case.label
        );
    }
}

// Better Auth 1.7.7은 서명 쿠키를 현재 secret(ctx.context.secret) 하나로만 검증한다.
// BETTER_AUTH_SECRETS의 이전 secret으로 서명된 쿠키는 거부된다.
#[test]
fn verify_uses_only_the_current_secret() {
    let v = vectors();
    let rotated = vec![v.secret.clone(), v.other_secret.clone()];
    let current = cookie::sign("token", &v.secret);
    let previous = cookie::sign("token", &v.other_secret);
    assert_eq!(cookie::verify(&current, &rotated).as_deref(), Some("token"));
    assert_eq!(cookie::verify(&previous, &rotated), None);
    assert_eq!(cookie::verify(&current, &[]), None);
}

#[test]
fn session_cookie_names() {
    assert_eq!(cookie::session_name(false), "better-auth.session_token");
    assert_eq!(
        cookie::session_name(true),
        "__Secure-better-auth.session_token"
    );
}

#[test]
fn verify_accepts_better_auth_hashes() {
    let v = vectors();
    assert_eq!(v.passwords.len(), 5);
    for p in &v.passwords {
        assert!(password::verify(&p.password, &p.hash), "{}", p.label);
        if let Some(nfkc) = &p.nfkc {
            assert!(password::verify(nfkc, &p.hash), "{} nfkc", p.label);
        }
        let wrong = format!("{}x", p.password);
        assert!(!password::verify(&wrong, &p.hash), "{} wrong", p.label);
    }
}

#[test]
fn verify_follows_better_auth_stored_format() {
    let p = &vectors().passwords[0];
    let (salt, key) = p.hash.split_once(':').unwrap();
    // split(":")의 앞 두 조각만 쓴다.
    assert!(password::verify(&p.password, &format!("{}:extra", p.hash)));
    // 저장 key는 소문자 hex 문자열로 비교한다.
    assert!(!password::verify(
        &p.password,
        &format!("{salt}:{}", key.to_uppercase())
    ));
    for stored in ["", ":", "nocolon", &format!("{salt}:"), &format!(":{key}")] {
        assert!(!password::verify(&p.password, stored), "{stored:?}");
    }
}

// `node scripts/auth-vectors.mjs --check`가 AX_AUTH_VECTORS_OUT을 주고 이 시험만 실행해
// Rust 해시를 TS verifyPassword로 검사한다.
#[test]
fn rust_hashes() {
    let v = vectors();
    let mut out = Vec::new();
    for p in &v.passwords {
        let hash = password::hash(&p.password);
        let (salt, key) = hash.split_once(':').unwrap();
        assert_eq!(salt.len(), 32);
        assert_eq!(key.len(), 128);
        assert!(
            hash.bytes()
                .all(|b| b == b':' || b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        );
        assert!(password::verify(&p.password, &hash), "{}", p.label);
        assert_ne!(hash, password::hash(&p.password), "salt는 매번 달라야 한다");
        out.push(serde_json::json!({ "label": p.label, "password": p.password, "hash": hash }));
    }
    if let Ok(path) = std::env::var("AX_AUTH_VECTORS_OUT") {
        std::fs::write(path, serde_json::to_string(&out).unwrap()).unwrap();
    }
}
