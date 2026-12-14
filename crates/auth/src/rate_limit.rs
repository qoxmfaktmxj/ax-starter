//! `/api/auth` 레이트리밋(Better Auth 1.7.7 `api/rate-limiter/index.mjs`, 메모리 저장).
//!
//! 프로젝트 설정(`packages/server/auth/auth.ts`)은 저장소를 정하지 않고 secondaryStorage도 없으므로
//! Better Auth는 프로세스 메모리에 센다. 규칙은 기본값, Better Auth 특수 규칙, 플러그인 규칙
//! (device-authorization), 프로젝트 `customRules` 순서로 덮어쓴다. 표는
//! `scripts/ratelimit-vectors.mjs`가 Better Auth에서 잰 값(`tests/fixtures/ratelimit-vectors.json`)과 같다.

use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{LazyLock, Mutex, PoisonError},
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};

const BASE_PATH: &str = "/api/auth";
/// Better Auth `MEMORY_STORE_MAX_ENTRIES`.
const MAX_ENTRIES: usize = 100_000;
const NO_TRUSTED_IP: &str = "no-trusted-ip";

/// 버킷을 나누는 클라이언트. [`crate::ip::client_ip`] 결과를 넣는다. None이면 경로별 공용 버킷이다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateKey(Option<IpAddr>);

impl RateKey {
    pub fn new(ip: Option<IpAddr>) -> Self {
        Self(ip)
    }
}

/// 한도 초과. 값은 `X-Retry-After` 초다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryAfter(pub u64);

/// Better Auth `rateLimitResponse`와 같은 429 응답.
impl IntoResponse for RetryAfter {
    fn into_response(self) -> Response {
        let mut response = (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::CONTENT_TYPE, "application/json")],
            r#"{"message":"Too many requests. Please try again later."}"#,
        )
            .into_response();
        response
            .headers_mut()
            .insert("x-retry-after", HeaderValue::from(self.0));
        response
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Rule {
    window: u64,
    max: u32,
}

/// 요청 경로(`/api/auth/...` 전체 pathname)를 세고 한도를 넘으면 `RetryAfter`를 돌려준다.
pub fn check(key: &RateKey, path: &str) -> Result<(), RetryAfter> {
    let path = normalize(path);
    let rule = rule(&path);
    let client = key
        .0
        .map_or_else(|| NO_TRUSTED_IP.to_owned(), |ip| ip.to_string());
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| {
            i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
        });
    STORE
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .consume(format!("{client}|{path}"), rule, now)
}

/// Better Auth `normalizePathname(req.url, "/api/auth")`: 끝 슬래시를 지우고 basePath를 뗀다.
fn normalize(pathname: &str) -> String {
    let trimmed = pathname.trim_end_matches('/');
    let pathname = if trimmed.is_empty() { "/" } else { trimmed };
    if pathname == BASE_PATH {
        return "/".to_owned();
    }
    match pathname.strip_prefix(BASE_PATH) {
        Some(rest) if rest.starts_with('/') => rest.to_owned(),
        _ => pathname.to_owned(),
    }
}

fn rule(path: &str) -> Rule {
    // auth.ts rateLimit: window 60, max 100.
    let mut rule = Rule {
        window: 60,
        max: 100,
    };
    // Better Auth getDefaultSpecialRules.
    if ["/sign-in", "/sign-up", "/change-password", "/change-email"]
        .iter()
        .any(|prefix| path.starts_with(prefix))
    {
        rule = Rule { window: 10, max: 3 };
    } else if [
        "/request-password-reset",
        "/send-verification-email",
        "/email-otp/send-verification-otp",
        "/email-otp/request-password-reset",
    ]
    .contains(&path)
        || path.starts_with("/forget-password")
    {
        rule = Rule { window: 60, max: 3 };
    }
    // device-authorization 플러그인: `/device`, window = expiresIn(5m), max 5.
    if path == "/device" {
        rule = Rule {
            window: 300,
            max: 5,
        };
    }
    // auth.ts customRules(정확히 같은 경로).
    match path {
        "/device/code" => Rule {
            window: 60,
            max: 12,
        },
        "/sign-in/social" | "/sign-in/username" => Rule {
            window: 60,
            max: 30,
        },
        _ => rule,
    }
}

struct Entry {
    count: u32,
    last_request: i64,
    expires_at: i64,
    /// Map 삽입 순서. 넘치면 오래 넣은 항목부터 지운다.
    seq: u64,
}

#[derive(Default)]
struct Store {
    entries: HashMap<String, Entry>,
    next_seq: u64,
}

static STORE: LazyLock<Mutex<Store>> = LazyLock::new(Mutex::default);

impl Store {
    /// Better Auth 메모리 저장의 `consume`(`pruneMemoryStore` 후 `decideConsume`).
    fn consume(&mut self, key: String, rule: Rule, now: i64) -> Result<(), RetryAfter> {
        self.prune(now);
        let window = i64::try_from(rule.window * 1000).unwrap_or(i64::MAX);
        let current = self
            .entries
            .get(&key)
            .filter(|entry| now < entry.expires_at);
        let count = match current {
            None => 1,
            Some(entry) if now - entry.last_request >= window => 1,
            Some(entry) if entry.count >= rule.max => {
                let wait = entry.last_request + window - now;
                return Err(RetryAfter(u64::try_from((wait + 999) / 1000).unwrap_or(0)));
            }
            Some(entry) => entry.count + 1,
        };
        let seq = match self.entries.get(&key) {
            Some(entry) => entry.seq,
            None => {
                self.next_seq += 1;
                self.next_seq
            }
        };
        self.entries.insert(
            key,
            Entry {
                count,
                last_request: now,
                expires_at: now + window,
                seq,
            },
        );
        Ok(())
    }

    fn prune(&mut self, now: i64) {
        self.entries.retain(|_, entry| now < entry.expires_at);
        let overflow = self.entries.len().saturating_sub(MAX_ENTRIES);
        if overflow == 0 {
            return;
        }
        let mut order: Vec<(u64, String)> = self
            .entries
            .iter()
            .map(|(key, entry)| (entry.seq, key.clone()))
            .collect();
        order.sort_unstable();
        for (_, key) in order.into_iter().take(overflow) {
            self.entries.remove(&key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LOGIN: Rule = Rule {
        window: 60,
        max: 30,
    };

    #[test]
    fn window_counts_from_the_last_allowed_request() {
        let mut store = Store::default();
        let key = || "k|/sign-in/username".to_owned();
        for n in 0..30 {
            assert_eq!(store.consume(key(), LOGIN, 1_000 + n), Ok(()));
        }
        // 마지막 허용 요청(1_029ms) 뒤 60초가 지나야 풀린다.
        assert_eq!(store.consume(key(), LOGIN, 31_029), Err(RetryAfter(30)));
        assert_eq!(store.consume(key(), LOGIN, 61_028), Err(RetryAfter(1)));
        assert_eq!(store.consume(key(), LOGIN, 61_029), Ok(()));
        assert_eq!(store.entries[&key()].count, 1);
    }

    #[test]
    fn normalize_matches_better_auth() {
        assert_eq!(
            normalize("/api/auth/sign-in/username/"),
            "/sign-in/username"
        );
        assert_eq!(normalize("/api/auth"), "/");
        assert_eq!(normalize("/api/auth/"), "/");
        assert_eq!(normalize("/api/authx"), "/api/authx");
        assert_eq!(normalize("/"), "/");
    }

    #[test]
    fn overflow_drops_oldest_inserted_entries() {
        let mut store = Store::default();
        for n in 0..=MAX_ENTRIES {
            let entry = Entry {
                count: 1,
                last_request: 0,
                expires_at: 60_000,
                seq: u64::try_from(n).unwrap_or(u64::MAX),
            };
            store.entries.insert(format!("k{n}"), entry);
        }
        store.prune(0);
        assert_eq!(store.entries.len(), MAX_ENTRIES);
        assert!(!store.entries.contains_key("k0"));
    }
}
