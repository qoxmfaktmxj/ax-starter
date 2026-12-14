//! 메일 계정. TS `packages/server/mail/account.ts` `mailAccount`.
//! 비밀번호가 로그에 남지 않도록 계정 타입에는 `Debug`를 구현하지 않는다.

use std::path::Path;

use ax_auth::{context::PASSWORD_ISSUER, policy};
use ax_kernel::{
    ApiProblem, Config,
    actor::{Actor, Permission},
    db::db_error,
    validate::is_uuid,
};
use axum::http::StatusCode;
use serde_json::Value;
use sqlx::PgPool;

use super::dto::is_email;

/// SMTP 또는 IMAP 서버.
#[derive(Clone)]
pub(super) struct Endpoint {
    pub host: String,
    pub port: u16,
    pub secure: bool,
}

#[derive(Clone)]
pub(super) struct MailAccount {
    pub address: String,
    pub user: String,
    pub pass: String,
    /// 시험 사서함(greenmail). TLS를 쓰지 않는다.
    pub fixture: bool,
    pub smtp: Endpoint,
    pub imap: Endpoint,
}

/// 시험 사서함 비밀번호(compose.yaml `GREENMAIL_OPTS`). fixture 프로필과 `AX_MAIL_FIXTURE=1`에서만 쓴다.
const FIXTURE_PASS: &str = "fixture-mail";
const FIXTURE_HOST: &str = "groupware-mail";
/// account.ts:58-65. `admin`은 비밀번호 계정만 받는다.
const FIXTURE_SUBJECTS: [&str; 6] = [
    "hr-admin",
    "org-manager",
    "education-reviewer",
    "purchase-user",
    "purchase-buyer",
    "purchase-manager",
];

fn unavailable() -> ApiProblem {
    ApiProblem::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "MAIL_CONFIG",
        "이 계정의 메일 연결 설정을 확인하세요.",
    )
}

/// TS `mailAccount(ctx)`. 순서: 요청 권한(403), 계정 재조회(403), 설정 파일(503) 또는 시험 사서함(503).
pub(super) async fn resolve(
    pool: &PgPool,
    config: &Config,
    actor: &Actor,
) -> Result<MailAccount, ApiProblem> {
    if !policy::can(actor, Permission::MailUse) {
        return Err(ApiProblem::forbidden("메일 사용 권한이 없습니다."));
    }
    let row = sqlx::query_file!("src/mail/sql/account.sql", actor.actor_id)
        .fetch_optional(pool)
        .await
        .map_err(|error| db_error(&error))?
        .filter(|row| {
            row.active != 0
                && row.authz_version == actor.authz_version
                && policy::for_role(&row.role_code)
                    .permissions
                    .contains(&Permission::MailUse)
        })
        .ok_or_else(|| ApiProblem::forbidden("메일 사용 권한이 변경되었습니다."))?;
    if let Some(path) = &config.mail_config_file {
        return from_file(path, &actor.actor_id.to_string())
            .await
            .ok_or_else(unavailable);
    }
    let password = row.issuer == PASSWORD_ISSUER;
    let known_issuer = password || row.issuer == config.oidc_issuer;
    let known_subject =
        (row.subject == "admin" && password) || FIXTURE_SUBJECTS.contains(&row.subject.as_str());
    if !(config.is_fixture() && config.mail_fixture && known_issuer && known_subject) {
        return Err(unavailable());
    }
    let address = format!(
        "{}{}@ax.example.test",
        if password { "" } else { "sso-" },
        row.subject
    );
    let endpoint = |port| Endpoint {
        host: FIXTURE_HOST.to_owned(),
        port,
        secure: false,
    };
    Ok(MailAccount {
        user: address.clone(),
        address,
        pass: FIXTURE_PASS.to_owned(),
        fixture: true,
        smtp: endpoint(3025),
        imap: endpoint(3143),
    })
}

/// `AX_MAIL_CONFIG_FILE`을 읽어 `configuration.parse`(account.ts:11-26)와 같이 검사한다.
/// 읽기, JSON, 스키마 중 하나라도 실패하거나 이 계정 항목이 없으면 `None`(503)이다.
async fn from_file(path: &Path, actor_id: &str) -> Option<MailAccount> {
    let raw = tokio::fs::read_to_string(path).await.ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    parse_file(&value, actor_id)
}

fn parse_file(value: &Value, actor_id: &str) -> Option<MailAccount> {
    let smtp = endpoint(value.get("smtp")?)?;
    let imap = endpoint(value.get("imap")?)?;
    let accounts = value.get("accounts")?.as_object()?;
    let mut found = None;
    for (key, entry) in accounts {
        if !is_uuid(key) {
            return None;
        }
        let address = entry.get("address")?.as_str().filter(|a| is_email(a))?;
        let user = non_empty(entry.get("user")?)?;
        let pass = non_empty(entry.get("pass")?)?;
        if key == actor_id {
            found = Some((address.to_owned(), user, pass));
        }
    }
    let (address, user, pass) = found?;
    Some(MailAccount {
        address,
        user,
        pass,
        fixture: false,
        smtp,
        imap,
    })
}

fn non_empty(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

/// `{ host: z.string().min(1), port: z.number().int().min(1).max(65535), secure: z.boolean() }`.
fn endpoint(value: &Value) -> Option<Endpoint> {
    let host = non_empty(value.get("host")?)?;
    let port = value.get("port")?.as_f64()?;
    if port.fract() != 0.0 || !(1.0..=65535.0).contains(&port) {
        return None;
    }
    let secure = value.get("secure")?.as_bool()?;
    // 1..=65535 범위의 정수임을 위에서 확인했다.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let port = port as u16;
    Some(Endpoint { host, port, secure })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use serde_json::json;

    use super::*;

    const ID: &str = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

    fn file(accounts: Value) -> Value {
        json!({
            "smtp": {"host": "smtp.example.test", "port": 465, "secure": true},
            "imap": {"host": "imap.example.test", "port": 993.0, "secure": true, "extra": 1},
            "accounts": accounts,
        })
    }

    #[test]
    fn config_file_follows_ts_schema() {
        let entry = json!({"address": "hr@example.test", "user": "hr", "pass": "p"});
        let account = parse_file(&file(json!({ ID: entry })), ID).unwrap();
        assert_eq!(account.address, "hr@example.test");
        assert_eq!((account.smtp.port, account.imap.port), (465, 993));
        assert!(!account.fixture && account.smtp.secure);
        // 다른 계정만 있으면 503.
        assert!(
            parse_file(
                &file(json!({ ID: entry })),
                "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
            )
            .is_none()
        );
        // 키가 uuid가 아니거나, 다른 항목이 스키마에 맞지 않으면 전체가 실패한다.
        assert!(parse_file(&file(json!({ ID: entry, "not-a-uuid": entry })), ID).is_none());
        let broken = json!({"address": "invalid", "user": "u", "pass": "p"});
        assert!(
            parse_file(
                &file(json!({ ID: entry, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee": broken })),
                ID
            )
            .is_none()
        );
        for bad in [
            json!({"address": "hr@example.test", "user": "", "pass": "p"}),
            json!({"address": "hr@example.test", "user": "u"}),
        ] {
            assert!(parse_file(&file(json!({ ID: bad })), ID).is_none());
        }
        for port in [json!(0), json!(65536), json!(25.5), json!("25")] {
            let mut value = file(json!({ ID: entry }));
            value["smtp"]["port"] = port;
            assert!(parse_file(&value, ID).is_none());
        }
        let mut value = file(json!({ ID: entry }));
        value["imap"]["host"] = json!("");
        assert!(parse_file(&value, ID).is_none());
    }
}
