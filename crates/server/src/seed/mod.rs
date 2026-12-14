//! 가상 계정과 업무 fixture 시드. TS `scripts/seed.ts`, `scripts/business-fixtures.ts`와 같은 행을 만든다.
//! 비밀번호는 local/test 프로필에서만 쓰며 로그에 남기지 않는다.

mod accounts;
mod business;

use anyhow::{Context, bail};
use ax_kernel::Config;
use sqlx::PgPool;
use uuid::{Uuid, uuid};

pub(crate) const ORG_A: Uuid = uuid!("11111111-1111-4111-8111-111111111111");
pub(crate) const ORG_B: Uuid = uuid!("22222222-2222-4222-8222-222222222222");
/// TS `PASSWORD_ISSUER`(`packages/server/auth/context.ts`).
pub(crate) const PASSWORD_ISSUER: &str = "local-password";

/// 비밀번호 로그인 가상 계정 한 개.
pub(crate) struct PasswordUser {
    pub username: &'static str,
    pub app_user_id: Uuid,
    pub role_code: &'static str,
    pub data_scope: &'static str,
    pub active: i32,
}

/// `seed`(기본 시드 뒤 업무 fixture까지)와 `seed --business`(업무 fixture만)를 실행한다.
/// `LOCAL_FIXTURE_PASSWORD`는 환경 변수에서 읽는다.
pub async fn run(pool: &PgPool, config: &Config, business: bool) -> anyhow::Result<()> {
    let password = std::env::var("LOCAL_FIXTURE_PASSWORD").ok();
    apply(pool, config, business, password.as_deref()).await
}

/// `run`과 같지만 비밀번호를 인자로 받는다. 검사는 TS와 같은 순서다.
pub async fn apply(
    pool: &PgPool,
    config: &Config,
    business: bool,
    password: Option<&str>,
) -> anyhow::Result<()> {
    if !config.is_fixture() {
        bail!(if business {
            "local/test 전용 시드입니다."
        } else {
            "가상 계정 시드는 local/test 프로필에서만 실행합니다."
        });
    }
    // JS `length`는 UTF-16 코드 단위 수다.
    let password = match password {
        Some(value) if value.encode_utf16().count() >= 8 => value,
        _ if business => bail!("LOCAL_FIXTURE_PASSWORD is required"),
        _ => bail!("LOCAL_FIXTURE_PASSWORD must have at least 8 characters"),
    };
    if business {
        return business::seed(pool, password).await;
    }
    accounts::seed(pool, config, password)
        .await
        .context("가상 계정 시드 실패")?;
    business::seed(pool, password).await
}
