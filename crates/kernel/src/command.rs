//! 멱등 명령. TS `packages/server/approvals/service.ts:58-60` `digest`와 `:112-171` `command()`와 같다.
//!
//! 해시 입력은 operation마다 TS가 실제로 해시하는 값과 같아야 한다(모듈 계획 0.2절 표).
//! 각 모듈은 `hash_input`으로 그 값을 만들고 [`run`]에 `payload`로 넘긴다.

use std::{fmt::Write as _, future::Future};

use serde_json::{Number, Value};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    ApiProblem,
    actor::Actor,
    audit::{self, AuditEvent, AuditOutcome},
    db::{Tx, db_error},
};

/// JavaScript `JSON.stringify(value)`와 같은 바이트를 만든다.
/// 키 순서는 `Value`의 삽입 순서(serde_json `preserve_order`), 숫자는 JS `Number#toString` 표기,
/// 문자열은 `"`, `\`, U+0000-U+001F만 이스케이프한다.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write_value(&mut out, value);
    out
}

/// sha256(JSON.stringify(value))의 소문자 16진 문자열.
pub fn digest(value: &Value) -> String {
    let hash = Sha256::digest(stringify(value).as_bytes());
    let mut hex = String::with_capacity(64);
    for byte in hash {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

fn write_value(out: &mut String, value: &Value) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => write_number(out, n),
        Value::String(s) => write_string(out, s),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(out, item);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, (key, item)) in map.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_string(out, key);
                out.push(':');
                write_value(out, item);
            }
            out.push('}');
        }
    }
}

fn write_string(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if u32::from(c) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", u32::from(c));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// JS는 JSON 숫자를 모두 배정밀도로 읽는다. 정수도 f64로 바꾼 뒤 ECMAScript Number::toString(10) 규칙으로 쓴다.
fn write_number(out: &mut String, n: &Number) {
    let x = n.as_f64().unwrap_or(0.0);
    if x == 0.0 {
        out.push('0'); // -0도 "0"
        return;
    }
    if !x.is_finite() {
        out.push_str("null");
        return;
    }
    if x < 0.0 {
        out.push('-');
    }
    // Rust `{:e}`는 왕복 가능한 가장 짧은 자릿수를 낸다(예: 1.2345e-7).
    let sci = format!("{:e}", x.abs());
    let (mantissa, exponent) = sci.split_once('e').unwrap_or((sci.as_str(), "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = i32::try_from(digits.len()).unwrap_or(i32::MAX);
    let n = exponent.parse::<i32>().unwrap_or(0) + 1;
    if k <= n && n <= 21 {
        out.push_str(&digits);
        out.extend(std::iter::repeat_n(
            '0',
            usize::try_from(n - k).unwrap_or(0),
        ));
    } else if 0 < n && n <= 21 {
        let (int, frac) = digits.split_at(usize::try_from(n).unwrap_or(0));
        out.push_str(int);
        out.push('.');
        out.push_str(frac);
    } else if -6 < n && n <= 0 {
        out.push_str("0.");
        out.extend(std::iter::repeat_n('0', usize::try_from(-n).unwrap_or(0)));
        out.push_str(&digits);
    } else {
        let (first, rest) = digits.split_at(1);
        out.push_str(first);
        if !rest.is_empty() {
            out.push('.');
            out.push_str(rest);
        }
        let e = n - 1;
        let _ = write!(out, "e{}{}", if e < 0 { '-' } else { '+' }, e.abs());
    }
}

/// `command_results`에 저장한 명령 결과.
#[derive(Debug, Clone)]
pub struct StoredCommand {
    pub payload_hash: String,
    pub authz_version: i32,
    pub http_status: i32,
    pub result: Value,
}

/// 키 `(actor_id, operation, request_id)`의 저장 결과. 인라인 멱등 모듈도 쓴다.
/// `request_id`는 본문 원문 그대로다(TS는 `z.uuid()` 검증만 하고 대소문자를 바꾸지 않고 저장한다).
/// 형식 검증은 HTTP 경계에서 [`crate::validate::uuid`]로 한다.
pub async fn lookup(
    tx: &mut Tx,
    actor_id: Uuid,
    operation: &str,
    request_id: &str,
) -> Result<Option<StoredCommand>, ApiProblem> {
    sqlx::query_as!(
        StoredCommand,
        "SELECT payload_hash, authz_version, http_status, result FROM command_results
         WHERE actor_id = $1 AND operation = $2 AND idempotency_key = $3",
        actor_id,
        operation,
        request_id,
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))
}

/// 명령 결과를 저장한다. 인라인 멱등 모듈도 쓴다.
#[allow(clippy::too_many_arguments)]
pub async fn store(
    tx: &mut Tx,
    actor_id: Uuid,
    operation: &str,
    request_id: &str,
    payload_hash: &str,
    authz_version: i32,
    http_status: u16,
    result: &Value,
) -> Result<(), ApiProblem> {
    sqlx::query!(
        "INSERT INTO command_results
           (actor_id, operation, idempotency_key, payload_hash, authz_version, http_status, result)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
        actor_id,
        operation,
        request_id,
        payload_hash,
        authz_version,
        i32::from(http_status),
        result,
    )
    .execute(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(())
}

/// TS `command()`. 같은 키와 같은 해시는 저장 결과를 그대로 돌려주고, 다른 해시는 409
/// `IDEMPOTENCY_KEY_REUSED`, 저장 당시와 권한 버전이 다르면 403이다. 처음이면 `f`를 실행하고
/// 결과와 성공 감사(`subject_ids = [result.id]`)를 같은 트랜잭션에 쓴다.
///
/// `actor`는 쓰기 트랜잭션 안에서 actor 잠금 후 재조회한 현재 계정이다. 같은 키의 동시 요청은 그 잠금으로 직렬화된다.
/// `changed_fields`는 성공 감사 행에 그대로 들어간다(TS 기본값 `["status", "steps"]`는 호출 측이 명시).
///
/// 트랜잭션은 소유권으로 넘기고 돌려받는다. `f`는 `|mut tx| async move { ... (tx, result) }` 형태다.
/// `AsyncFnOnce(&mut Tx)` 경계는 rustc가 Future의 Send를 증명하지 못해 axum 핸들러에서 쓸 수 없다.
pub async fn run<F, Fut>(
    mut tx: Tx,
    actor: &Actor,
    operation: &str,
    request_id: &str,
    payload: &Value,
    changed_fields: &[&str],
    f: F,
) -> (Tx, Result<Value, ApiProblem>)
where
    F: FnOnce(Tx) -> Fut,
    Fut: Future<Output = (Tx, Result<Value, ApiProblem>)> + Send,
{
    let hash = digest(payload);
    match lookup(&mut tx, actor.actor_id, operation, request_id).await {
        Err(problem) => return (tx, Err(problem)),
        Ok(Some(previous)) => {
            let replay = if previous.authz_version != actor.authz_version {
                Err(ApiProblem::forbidden("권한이 변경되었습니다."))
            } else if previous.payload_hash != hash {
                Err(ApiProblem::conflict(
                    "같은 요청 ID의 내용이 다릅니다.",
                    "IDEMPOTENCY_KEY_REUSED",
                ))
            } else {
                Ok(previous.result)
            };
            return (tx, replay);
        }
        Ok(None) => {}
    }
    let (mut tx, result) = f(tx).await;
    let finished = match result {
        Ok(result) => {
            finish(
                &mut tx,
                actor,
                operation,
                request_id,
                &hash,
                changed_fields,
                result,
            )
            .await
        }
        Err(problem) => Err(problem),
    };
    (tx, finished)
}

/// 처음 실행한 명령의 결과와 성공 감사를 쓴다.
async fn finish(
    tx: &mut Tx,
    actor: &Actor,
    operation: &str,
    request_id: &str,
    hash: &str,
    changed_fields: &[&str],
    result: Value,
) -> Result<Value, ApiProblem> {
    // TS는 `T extends { id: string }`로 결과 id를 강제한다.
    let Some(id) = result.get("id").and_then(Value::as_str) else {
        tracing::error!(operation, "command result has no string id");
        return Err(ApiProblem::internal());
    };
    let subject = id.to_owned();
    store(
        tx,
        actor.actor_id,
        operation,
        request_id,
        hash,
        actor.authz_version,
        200,
        &result,
    )
    .await?;
    let mut event = AuditEvent::new(actor, operation, AuditOutcome::Success);
    event.subject_ids = vec![subject];
    event.changed_fields = changed_fields.iter().map(|f| (*f).to_owned()).collect();
    audit::write(tx, event).await?;
    Ok(result)
}
