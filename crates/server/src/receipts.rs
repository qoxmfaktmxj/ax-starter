use crate::AppState;
use ax_auth::{context, policy};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    validate::validation_problem,
};
use axum::{
    Json,
    extract::{RawQuery, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde::Serialize;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    id: Uuid,
    received_at: String,
    organization: String,
    number: String,
    code: String,
    name: String,
    unit: String,
    quantity: i32,
    location: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Register {
    rows: Vec<Receipt>,
    has_next: bool,
}

#[utoipa::path(get, path = "/api/purchase-receipts",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("page" = Option<i32>, Query, minimum = 1, maximum = 100000)),
    responses((status = 200, body = Register), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
pub async fn list(
    State(state): State<AppState>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    // TS 순서: 요청 컨텍스트, page 검증, 입고 장부(apps/web/app/api/purchase-receipts/route.ts).
    let result = async {
        let actor = context::resolve(&state.db, &headers, &state.config).await?;
        let page = page(query.as_deref())?;
        read(&state.db, &actor, page).await
    };
    match result.await {
        Ok(register) => Json(register).into_response(),
        Err(problem) => problem.into_response(),
    }
}

/// TS `receiptRegister`: 업무 계정 재확인, `purchase.order.create`, 발주 조직 범위.
async fn read(db: &sqlx::PgPool, actor: &Actor, page: i64) -> Result<Register, ApiProblem> {
    let mut tx = db.begin().await.map_err(|error| failed(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| failed(&error))?;
    // approvals/service.ts `approvalActor`.
    let current = sqlx::query!(
        "SELECT active, authz_version, role_code, data_scope, org_id FROM app_users WHERE id = $1",
        actor.actor_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|error| failed(&error))?
    .filter(|row| row.active != 0 && row.authz_version == actor.authz_version)
    .ok_or_else(|| ApiProblem::forbidden("현재 업무 권한을 확인하세요."))?;
    // approvals/service.ts `requireGrant`: 요청 시점 권한과 현재 역할 정책이 모두 허용해야 한다.
    let grant = Permission::PurchaseOrderCreate;
    if !(policy::can(actor, grant)
        && policy::for_role(&current.role_code)
            .permissions
            .contains(&grant))
    {
        return Err(ApiProblem::forbidden("이 작업을 수행할 권한이 없습니다."));
    }
    // purchasing/service.ts `orderScope`.
    let scope = match (current.data_scope.as_str(), current.org_id) {
        ("ALL", _) => None,
        ("ORG", Some(id)) => Some(id),
        _ => return Err(ApiProblem::forbidden("발주 담당 조직이 필요합니다.")),
    };
    let mut rows = sqlx::query_file_as!(Receipt, "src/receipts.sql", scope, (page - 1) * 20)
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| failed(&error))?;
    tx.commit().await.map_err(|error| failed(&error))?;
    let has_next = rows.len() > 20;
    rows.truncate(20);
    Ok(Register { rows, has_next })
}

fn failed(error: &sqlx::Error) -> ApiProblem {
    tracing::error!(%error, "receipt query failed");
    ApiProblem::internal()
}

const MAX_PAGE: f64 = 100_000.0;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// TS `receiptPage`: `searchParams.get("page") ?? 1`을
/// `z.coerce.number().int().positive().max(100000)`로 검사한다(Zod 4 메시지).
fn page(query: Option<&str>) -> Result<i64, ApiProblem> {
    let Some(raw) = form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .find(|(name, _)| name == "page")
        .map(|(_, value)| value)
    else {
        return Ok(1);
    };
    let value = js_number(&raw);
    let mut failures = Vec::new();
    if value.is_nan() {
        failures.push("Invalid input: expected number, received NaN");
    } else if value.is_infinite() {
        failures.push(if value > 0.0 {
            "Invalid input: expected number, received Infinity"
        } else {
            "Invalid input: expected number, received -Infinity"
        });
    } else if value.fract() != 0.0 {
        failures.push("Invalid input: expected int, received number");
    } else {
        if value > MAX_SAFE_INTEGER {
            failures.push("Too big: expected int to be <=9007199254740991");
        }
        if value < -MAX_SAFE_INTEGER {
            failures.push("Too small: expected int to be >=-9007199254740991");
        }
        if value <= 0.0 {
            failures.push("Too small: expected number to be >0");
        }
        if value > MAX_PAGE {
            failures.push("Too big: expected number to be <=100000");
        }
    }
    if failures.is_empty() {
        // 1..=100000 안의 정수다.
        #[allow(clippy::cast_possible_truncation)]
        return Ok(value as i64);
    }
    Err(validation_problem(
        failures
            .into_iter()
            .map(|message| (Vec::new(), message.to_owned())),
    ))
}

/// JS `Number(string)`: 앞뒤 공백을 빼고, 빈 문자열은 0, 0x/0o/0b 정수, 부호 있는 십진수와
/// `Infinity`를 읽는다. 그 밖은 NaN.
fn js_number(text: &str) -> f64 {
    let text = text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            if digits.is_empty() {
                return f64::NAN;
            }
            return digits
                .chars()
                .try_fold(0.0, |total: f64, c| {
                    c.to_digit(radix)
                        .map(|digit| total * f64::from(radix) + f64::from(digit))
                })
                .unwrap_or(f64::NAN);
        }
    }
    let (sign, unsigned) = match text.strip_prefix('-') {
        Some(rest) => (-1.0, rest),
        None => (1.0, text.strip_prefix('+').unwrap_or(text)),
    };
    if unsigned == "Infinity" {
        return sign * f64::INFINITY;
    }
    if !is_decimal_literal(unsigned) {
        return f64::NAN;
    }
    unsigned
        .parse::<f64>()
        .map_or(f64::NAN, |value| sign * value)
}

/// `StrUnsignedDecimalLiteral`: 숫자, 소수점, 지수만. 소수점 양쪽이 모두 비면 안 된다.
fn is_decimal_literal(text: &str) -> bool {
    let (mantissa, exponent) = match text.find(['e', 'E']) {
        Some(index) => (&text[..index], Some(&text[index + 1..])),
        None => (text, None),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = |part: &str| part.bytes().all(|b| b.is_ascii_digit());
    let mantissa_ok =
        digits(whole) && digits(fraction) && !(whole.is_empty() && fraction.is_empty());
    let exponent_ok = exponent.is_none_or(|exponent| {
        let exponent = exponent.strip_prefix(['+', '-']).unwrap_or(exponent);
        !exponent.is_empty() && digits(exponent)
    });
    mantissa_ok && exponent_ok
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use super::page;

    /// Node 24, Zod 4.6.6에서 `receiptPage`로 잰 결과.
    #[test]
    fn page_matches_zod() {
        let ok: &[(&str, i64)] = &[
            ("", 1),
            ("other=3", 1),
            ("page=2", 2),
            ("page=+2", 2),
            ("page=%E2%80%892", 2),
            ("page=0x10", 16),
            ("page=0b11", 3),
            ("page=0o17", 15),
            ("page=1e3", 1000),
            ("page=1E3", 1000),
            ("page=.5e1", 5),
            ("page=%2B.5e1", 5),
            ("page=5.", 5),
            ("page=1.0", 1),
            ("page=00012", 12),
            ("page=2&page=x", 2),
            ("page=%C2%A02%0A", 2),
            ("page=%E2%80%A82%EF%BB%BF", 2),
            ("page=100000", 100_000),
        ];
        for (query, expected) in ok {
            assert_eq!(page(Some(query)).unwrap(), *expected, "{query}");
        }
        let nan = "Invalid input: expected number, received NaN";
        let small = "Too small: expected number to be >0";
        let big = "Too big: expected number to be <=100000";
        let int = "Invalid input: expected int, received number";
        let failed: &[(&str, &[&str])] = &[
            ("page=", &[small]),
            ("page=%20", &[small]),
            ("page=0", &[small]),
            ("page=-0", &[small]),
            ("page=-1", &[small]),
            ("page=1e-400", &[small]),
            ("page=100001", &[big]),
            ("page=abc", &[nan]),
            ("page=1_0", &[nan]),
            ("page=-0x10", &[nan]),
            ("page=%2B0x10", &[nan]),
            ("page=0x", &[nan]),
            ("page=1e", &[nan]),
            ("page=e1", &[nan]),
            ("page=.", &[nan]),
            ("page=%E1%A0%8E2", &[nan]),
            ("page=2.5", &[int]),
            ("page=-1.5", &[int]),
            ("page=-.5", &[int]),
            (
                "page=Infinity",
                &["Invalid input: expected number, received Infinity"],
            ),
            (
                "page=1e400",
                &["Invalid input: expected number, received Infinity"],
            ),
            (
                "page=-Infinity",
                &["Invalid input: expected number, received -Infinity"],
            ),
            (
                "page=1e20",
                &["Too big: expected int to be <=9007199254740991", big],
            ),
            (
                "page=9007199254740993",
                &["Too big: expected int to be <=9007199254740991", big],
            ),
            (
                "page=-1e20",
                &["Too small: expected int to be >=-9007199254740991", small],
            ),
        ];
        for (query, messages) in failed {
            let problem = page(Some(query)).unwrap_err();
            assert_eq!(problem.status.as_u16(), 422, "{query}");
            assert_eq!(problem.message, "입력값을 확인하세요", "{query}");
            let body = serde_json::to_value(&problem).unwrap();
            assert_eq!(
                body["details"]["formErrors"],
                serde_json::json!(messages),
                "{query}"
            );
            assert_eq!(
                body["details"]["fieldErrors"],
                serde_json::json!({}),
                "{query}"
            );
            let issues: Vec<_> = messages
                .iter()
                .map(|message| serde_json::json!({ "path": [], "message": message }))
                .collect();
            assert_eq!(body["issues"], serde_json::json!(issues), "{query}");
        }
    }
}
