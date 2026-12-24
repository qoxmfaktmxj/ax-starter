//! TS `scripts/business-fixtures.ts`. 기존 계정과 비밀번호는 바꾸지 않는다(`ON CONFLICT DO NOTHING`).

use anyhow::{Context, bail};
use sqlx::PgPool;
use uuid::{Uuid, uuid};

use super::{PASSWORD_ISSUER, PasswordUser};
use ax_auth::password;

const ACCOUNTS: [PasswordUser; 5] = [
    PasswordUser {
        username: "finance-manager",
        app_user_id: uuid!("b39fe2e5-d523-4a11-95e0-d748e089de01"),
        role_code: "FINANCE_MANAGER",
        data_scope: "ALL",
        active: 1,
    },
    PasswordUser {
        username: "production-manager",
        app_user_id: uuid!("b39fe2e5-d523-4a11-95e0-d748e089de02"),
        role_code: "PRODUCTION_MANAGER",
        data_scope: "ORG",
        active: 1,
    },
    PasswordUser {
        username: "sales-manager",
        app_user_id: uuid!("b39fe2e5-d523-4a11-95e0-d748e089de03"),
        role_code: "SALES_MANAGER",
        data_scope: "ORG",
        active: 1,
    },
    PasswordUser {
        username: "finance-closer",
        app_user_id: uuid!("b39fe2e5-d523-4a11-95e0-d748e089de04"),
        role_code: "FINANCE_MANAGER",
        data_scope: "ALL",
        active: 1,
    },
    PasswordUser {
        username: "production-operator",
        app_user_id: uuid!("b39fe2e5-d523-4a11-95e0-d748e089de05"),
        role_code: "PRODUCTION_OPERATOR",
        data_scope: "ORG",
        active: 1,
    },
];

/// (code, name, type, is_bank)
const FINANCE_ACCOUNTS: [(&str, &str, &str, bool); 15] = [
    ("1010", "보통예금", "ASSET", true),
    ("1100", "매출채권", "ASSET", false),
    ("1500", "기계장치", "ASSET", false),
    ("1510", "감가상각누계액", "ASSET", false),
    ("2100", "매입채무", "LIABILITY", false),
    ("2200", "미지급급여", "LIABILITY", false),
    ("2300", "예수금", "LIABILITY", false),
    ("2310", "지방소득세 예수금", "LIABILITY", false),
    ("2210", "미지급퇴직금", "LIABILITY", false),
    ("2220", "퇴직연금 이전 미지급금", "LIABILITY", false),
    ("5110", "퇴직급여", "EXPENSE", false),
    ("4100", "매출", "INCOME", false),
    ("5100", "급여", "EXPENSE", false),
    ("5200", "감가상각비", "EXPENSE", false),
    ("5300", "소모품비", "EXPENSE", false),
];

pub(super) async fn seed(pool: &PgPool, fixture_password: &str) -> anyhow::Result<()> {
    let hash = password::hash(fixture_password);
    #[expect(
        clippy::disallowed_methods,
        reason = "일회 실행 CLI라 요청 취소가 없다"
    )]
    let mut tx = pool.begin().await?;
    let org: Option<Uuid> =
        sqlx::query_scalar!("SELECT id FROM organizations WHERE id = $1", super::ORG_A)
            .fetch_optional(&mut *tx)
            .await?;
    let Some(org) = org else {
        bail!("기본 가상 조직 시드를 먼저 적용하세요.");
    };
    for (code, name, kind, is_bank) in FINANCE_ACCOUNTS {
        sqlx::query!(
            "INSERT INTO finance_accounts (code, name, type, is_bank) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
            code,
            name,
            kind,
            is_bank,
        )
        .execute(&mut *tx)
        .await?;
    }
    for row in &ACCOUNTS {
        let user_id = format!("password-{}", row.username);
        super::accounts::insert_user(&mut tx, &user_id, row.username).await?;
        let owner: Option<String> =
            sqlx::query_scalar!(r#"SELECT id FROM "user" WHERE username = $1"#, row.username)
                .fetch_optional(&mut *tx)
                .await?;
        if owner.as_deref() != Some(user_id.as_str()) {
            bail!("가상 계정 이름이 기존 계정과 겹칩니다.");
        }
        sqlx::query!(
            "INSERT INTO account (id, account_id, provider_id, user_id, password, updated_at) \
             VALUES ($1, $2, 'credential', $2, $3, now() AT TIME ZONE 'UTC') ON CONFLICT DO NOTHING",
            format!("{user_id}-credential"),
            user_id,
            hash,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query!(
            "INSERT INTO app_users (id, issuer, subject, org_id, role_code, data_scope, active) \
             VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING",
            row.app_user_id,
            PASSWORD_ISSUER,
            row.username,
            org,
            row.role_code,
            row.data_scope,
            row.active,
        )
        .execute(&mut *tx)
        .await
        .context("app_users 삽입")?;
    }
    tx.commit().await?;
    Ok(())
}
