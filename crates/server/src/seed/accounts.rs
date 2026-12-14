//! TS `scripts/seed.ts`. 같은 행을 같은 순서로 한 트랜잭션에서 만든다.

use ax_auth::password;
use ax_kernel::{Config, db::Tx};
use sqlx::PgPool;
use uuid::{Uuid, uuid};

use super::{ORG_A, ORG_B, PASSWORD_ISSUER, PasswordUser};

/// TS는 `String(number).padStart(12, "0")`을 UUID 끝 12자리에 그대로 쓴다. 십진 숫자를 16진 자리로 옮긴다.
const fn employee_id(number: u128) -> Uuid {
    let (mut rest, mut shift, mut tail) = (number, 0, 0u128);
    while rest > 0 {
        tail |= (rest % 10) << shift;
        shift += 4;
        rest /= 10;
    }
    Uuid::from_u128(0x0000_0000_0000_4000_8000_0000_0000_0000 | tail)
}

/// (id, subject, employee, role, scope, active)
type SsoUser = (
    Uuid,
    &'static str,
    Option<Uuid>,
    &'static str,
    &'static str,
    i32,
);

/// SSO 계정. TS 값과 같은 순서다.
const SSO_USERS: [SsoUser; 7] = [
    (
        uuid!("88888888-8888-4888-8888-888888888888"),
        "purchase-user",
        Some(employee_id(7)),
        "PURCHASE_REQUESTER",
        "SELF",
        1,
    ),
    (
        uuid!("99999999-9999-4999-8999-999999999999"),
        "purchase-manager",
        Some(employee_id(6)),
        "PURCHASE_MANAGER",
        "SELF",
        1,
    ),
    (
        uuid!("12121212-1212-4212-8212-121212121212"),
        "purchase-buyer",
        Some(employee_id(8)),
        "PURCHASER",
        "ORG",
        1,
    ),
    (
        uuid!("44444444-4444-4444-8444-444444444444"),
        "education-reviewer",
        Some(employee_id(5)),
        "EDUCATION_REVIEWER",
        "SELF",
        1,
    ),
    (
        uuid!("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
        "hr-admin",
        Some(employee_id(1)),
        "HR_ADMIN",
        "ALL",
        1,
    ),
    (
        uuid!("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"),
        "org-manager",
        Some(employee_id(2)),
        "ORG_MANAGER",
        "ORG",
        1,
    ),
    (
        uuid!("cccccccc-cccc-4ccc-8ccc-cccccccccccc"),
        "inactive-user",
        None,
        "ORG_MANAGER",
        "ORG",
        0,
    ),
];

/// 비밀번호 로그인 계정과 연결 사원. 구매 계정 3개가 먼저다.
const PASSWORD_USERS: [(PasswordUser, Option<Uuid>); 7] = [
    (
        PasswordUser {
            username: "purchase-user",
            app_user_id: uuid!("55555555-5555-4555-8555-555555555555"),
            role_code: "PURCHASE_REQUESTER",
            data_scope: "SELF",
            active: 1,
        },
        Some(employee_id(7)),
    ),
    (
        PasswordUser {
            username: "purchase-manager",
            app_user_id: uuid!("66666666-6666-4666-8666-666666666666"),
            role_code: "PURCHASE_MANAGER",
            data_scope: "SELF",
            active: 1,
        },
        Some(employee_id(6)),
    ),
    (
        PasswordUser {
            username: "purchase-buyer",
            app_user_id: uuid!("77777777-7777-4777-8777-777777777777"),
            role_code: "PURCHASER",
            data_scope: "ORG",
            active: 1,
        },
        Some(employee_id(8)),
    ),
    (
        PasswordUser {
            username: "education-reviewer",
            app_user_id: uuid!("33333333-3333-4333-8333-333333333333"),
            role_code: "EDUCATION_REVIEWER",
            data_scope: "SELF",
            active: 1,
        },
        Some(employee_id(5)),
    ),
    (
        PasswordUser {
            username: "hr-admin",
            app_user_id: uuid!("dddddddd-dddd-4ddd-8ddd-dddddddddddd"),
            role_code: "HR_ADMIN",
            data_scope: "ALL",
            active: 1,
        },
        Some(employee_id(1)),
    ),
    (
        PasswordUser {
            username: "org-manager",
            app_user_id: uuid!("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"),
            role_code: "ORG_MANAGER",
            data_scope: "ORG",
            active: 1,
        },
        Some(employee_id(2)),
    ),
    (
        PasswordUser {
            username: "inactive-user",
            app_user_id: uuid!("ffffffff-ffff-4fff-8fff-ffffffffffff"),
            role_code: "ORG_MANAGER",
            data_scope: "ORG",
            active: 0,
        },
        None,
    ),
];

struct Employee {
    id: Uuid,
    no: String,
    name: String,
    org: Uuid,
    position: &'static str,
    hire_date: String,
    status: &'static str,
    email: String,
    salary: String,
}

fn employees() -> Vec<Employee> {
    (1..=24u128)
        .map(|number| Employee {
            id: employee_id(number),
            no: format!("E{number:03}"),
            name: if number == 2 || number == 14 {
                "김가람".to_owned()
            } else {
                format!("가상사원{number:02}")
            },
            org: if number <= 12 { ORG_A } else { ORG_B },
            position: if number % 3 == 0 { "선임" } else { "사원" },
            hire_date: if number == 1 {
                "2024-01-31".to_owned()
            } else {
                format!("2024-{:02}-15", (number % 12) + 1)
            },
            status: if number % 9 == 0 { "LEAVE" } else { "ACTIVE" },
            email: if number == 4 {
                String::new()
            } else {
                format!("employee{number}@example.invalid")
            },
            salary: if number == 1 {
                "9999999999999999.99".to_owned()
            } else {
                format!("{}.00", 3_000_000 + number * 10_000)
            },
        })
        .collect()
}

/// TS `exampleEducationCourses`(`packages/contracts/education-requests.ts`).
fn education_courses() -> impl Iterator<Item = (String, String, String)> {
    const TITLES: [&str; 4] = ["서비스 기획", "데이터 분석", "고객 응대", "프로젝트 관리"];
    (0..24usize).map(|index| {
        (
            (index + 1).to_string(),
            format!("ED-{:03}", index + 1),
            format!("{} {}차", TITLES[index % 4], index / 4 + 1),
        )
    })
}

/// `user` 행. 이미 있으면 그대로 둔다.
pub(super) async fn insert_user(tx: &mut Tx, id: &str, username: &str) -> sqlx::Result<()> {
    sqlx::query!(
        r#"INSERT INTO "user" (id, name, email, email_verified, username, display_username)
           VALUES ($1, $2, $3, false, $2, $2) ON CONFLICT DO NOTHING"#,
        id,
        username,
        format!("{username}@password.example.invalid"),
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn seed(
    pool: &PgPool,
    config: &Config,
    fixture_password: &str,
) -> anyhow::Result<()> {
    let hash = password::hash(fixture_password);
    #[expect(
        clippy::disallowed_methods,
        reason = "일회 실행 CLI라 요청 취소가 없다"
    )]
    let mut tx = pool.begin().await?;

    for (id, code, name) in education_courses() {
        sqlx::query!(
            "INSERT INTO education_courses (id, code, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
            id,
            code,
            name,
        )
        .execute(&mut *tx)
        .await?;
    }

    let mut org_a_added = false;
    for (id, code, name) in [
        (ORG_A, "A", "가상조직A"),
        (ORG_B, "B", "가상조직B 매우 긴 조직명 검증 부서"),
    ] {
        let added = sqlx::query_scalar!(
            "INSERT INTO organizations (id, code, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id",
            id,
            code,
            name,
        )
        .fetch_optional(&mut *tx)
        .await?;
        org_a_added |= added == Some(ORG_A);
    }

    let rows = employees();
    let mut added_employees = Vec::new();
    for row in &rows {
        let added = sqlx::query_scalar!(
            "INSERT INTO employees (id, employee_no, name, org_id, position, hire_date, status, email, monthly_salary)
             VALUES ($1, $2, $3, $4, $5, $6::text::date, $7, $8, $9::text::numeric)
             ON CONFLICT DO NOTHING RETURNING id",
            row.id,
            row.no,
            row.name,
            row.org,
            row.position,
            row.hire_date,
            row.status,
            row.email,
            row.salary,
        )
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(id) = added {
            added_employees.push(id);
        }
    }

    if config.profile == "test" {
        for row in &rows {
            sqlx::query!(
                "INSERT INTO payroll_profiles (employee_id, org_id, effective_from, monthly_salary, evidence_ref, reason, source)
                 VALUES ($1, $2, $3::text::date, $4::text::numeric, '가상 사원 시드', '격리 검사에 알려진 가상 급여 기준', 'BASELINE')
                 ON CONFLICT DO NOTHING",
                row.id,
                row.org,
                row.hire_date,
                row.salary,
            )
            .execute(&mut *tx)
            .await?;
        }
    } else {
        // 신규 사원만. 시작일은 입사일과 업무 시간대 오늘 중 늦은 날이다.
        for row in rows.iter().filter(|row| added_employees.contains(&row.id)) {
            sqlx::query!(
                "INSERT INTO payroll_profiles (employee_id, org_id, effective_from, monthly_salary, evidence_ref, reason, source)
                 VALUES ($1, $2, GREATEST($3::text::date, (now() AT TIME ZONE 'Asia/Seoul')::date), $4::text::numeric, '가상 사원 시드', '신규 가상 사원 급여 기준', 'BASELINE')
                 ON CONFLICT DO NOTHING",
                row.id,
                row.org,
                row.hire_date,
                row.salary,
            )
            .execute(&mut *tx)
            .await?;
        }
    }

    for kind in ["education", "purchase"] {
        let head = sqlx::query_scalar!(
            "INSERT INTO approval_policies (kind) VALUES ($1) ON CONFLICT DO NOTHING RETURNING kind",
            kind,
        )
        .fetch_optional(&mut *tx)
        .await?;
        if head.is_none() {
            continue;
        }
        let version = sqlx::query_scalar!(
            "INSERT INTO approval_policy_versions (kind, version) VALUES ($1, 1) RETURNING id",
            kind,
        )
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query!(
            "INSERT INTO approval_policy_steps (version_id, ordinal, label, source)
             VALUES ($1, 1, '조직 책임자', 'ORG_MANAGER_OF_APPLICANT')",
            version,
        )
        .execute(&mut *tx)
        .await?;
        let (label, named) = if kind == "education" {
            ("교육 담당자", employee_id(5))
        } else {
            ("구매 책임자", employee_id(6))
        };
        sqlx::query!(
            "INSERT INTO approval_policy_steps (version_id, ordinal, label, source, employee_id)
             VALUES ($1, 2, $2, 'NAMED_EMPLOYEE', $3)",
            version,
            label,
            named,
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query!(
            "UPDATE approval_policies SET version_id = $1, revision = 1 WHERE kind = $2",
            version,
            kind,
        )
        .execute(&mut *tx)
        .await?;
    }

    for (code, name, unit) in [("IT-001", "노트북", "대"), ("IT-002", "도킹스테이션", "개")]
    {
        sqlx::query!(
            "INSERT INTO purchase_items (code, name, unit) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
            code,
            name,
            unit,
        )
        .execute(&mut *tx)
        .await?;
    }
    for (code, name) in [("SUP-A", "가상 공급사 A"), ("SUP-B", "가상 공급사 B")] {
        sqlx::query!(
            "INSERT INTO purchase_suppliers (code, name) VALUES ($1, $2) ON CONFLICT DO NOTHING",
            code,
            name,
        )
        .execute(&mut *tx)
        .await?;
    }
    if org_a_added {
        sqlx::query!(
            "UPDATE organizations SET manager_employee_id = $1 WHERE id = $2",
            employee_id(2),
            ORG_A,
        )
        .execute(&mut *tx)
        .await?;
    }

    for (id, subject, employee, role, scope, active) in SSO_USERS {
        sqlx::query!(
            "INSERT INTO app_users (id, issuer, subject, employee_id, org_id, active, role_code, data_scope)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING",
            id,
            config.oidc_issuer,
            subject,
            employee,
            ORG_A,
            active,
            role,
            scope,
        )
        .execute(&mut *tx)
        .await?;
    }
    for (entry, employee) in &PASSWORD_USERS {
        sqlx::query!(
            "INSERT INTO app_users (id, issuer, subject, employee_id, org_id, active, role_code, data_scope)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING",
            entry.app_user_id,
            PASSWORD_ISSUER,
            entry.username,
            *employee,
            ORG_A,
            entry.active,
            entry.role_code,
            entry.data_scope,
        )
        .execute(&mut *tx)
        .await?;
    }

    for (entry, _) in &PASSWORD_USERS {
        let user_id = format!("password-{}", entry.username);
        insert_user(&mut tx, &user_id, entry.username).await?;
        // 비밀번호 값이 바뀌어도 다시 seed하면 반영되게 갱신한다.
        sqlx::query!(
            "INSERT INTO account (id, account_id, provider_id, user_id, password, updated_at)
             VALUES ($1, $2, 'credential', $2, $3, now() AT TIME ZONE 'UTC')
             ON CONFLICT (id) DO UPDATE SET password = excluded.password, updated_at = excluded.updated_at",
            format!("{user_id}-credential"),
            user_id,
            hash,
        )
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}
