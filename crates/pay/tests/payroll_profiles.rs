use ax_pay::{
    payroll::calculation::whole_won_salary,
    payroll_profiles::{PayrollProfileCommand, PayrollProfileQuery},
};
use serde_json::json;

fn parse(salary: &str) -> bool {
    PayrollProfileCommand::parse(&json!({
        "action":"schedule","requestId":"11111111-1111-4111-8111-111111111111",
        "employeeId":"22222222-2222-4222-8222-222222222222","effectiveFrom":"2027-01-01",
        "evidenceRef":"HR-PAY-TEST","reason":"가상 기본급 기준","monthlySalary":salary
    }))
    .is_ok()
}

#[test]
fn accepts_whole_won_with_up_to_fourteen_digits() {
    for raw in [
        "1",
        "3000000",
        "3000000.0",
        "3000000.00",
        "99999999999999.00",
    ] {
        assert!(parse(raw), "{raw}");
        assert_eq!(whole_won_salary(Some(raw)), raw.split('.').next());
    }
    assert!(parse(" 3000000.00 "));
    assert_eq!(whole_won_salary(Some(" 3000000.00 ")), None);
}

#[test]
fn rejects_non_positive_fractional_and_oversized_salaries() {
    for raw in [
        "0",
        "0.00",
        "3000000.01",
        "3000000.5",
        "3000000.001",
        "100000000000000",
        "-3000000",
        "01",
        "1.000",
        "1.",
    ] {
        assert!(!parse(raw), "{raw}");
        assert_eq!(whole_won_salary(Some(raw)), None);
    }
    assert_eq!(whole_won_salary(None), None);
}

#[test]
fn validates_dates_and_coerces_the_last_page_parameter() {
    assert!(PayrollProfileQuery::parse(Some("page=0&page=1e2&asOf=2024-02-29")).is_ok());
    for query in [
        "page=0",
        "page=10001",
        "asOf=2026-02-29",
        "asOf=1899-12-31",
        "asOf=9999-01-01",
    ] {
        assert!(PayrollProfileQuery::parse(Some(query)).is_err(), "{query}");
    }
}

#[sqlx::test]
#[allow(clippy::unwrap_used)]
async fn both_session_and_reloaded_account_must_manage_payroll(pool: sqlx::PgPool) {
    use ax_auth::policy::permissions_for_role;
    use ax_kernel::{
        actor::{Actor, DataScope},
        db,
        write::{self, RowLock},
    };
    use ax_pay::payroll::access::require_manager;
    use uuid::Uuid;

    // 이 시험에서는 초기 스키마의 app_users 재조회만 사용한다.
    sqlx::raw_sql(include_str!(
        "../../../db/migrations/0000_adorable_the_phantom.sql"
    ))
    .execute(&pool)
    .await
    .unwrap();
    let id = Uuid::new_v4();
    let mut tx = db::begin(&pool).await.unwrap();
    sqlx::query("INSERT INTO app_users(id,issuer,subject,role_code,data_scope) VALUES($1,'payroll-test','manager','HR_ADMIN','ALL')")
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    let admin = Actor {
        actor_id: id,
        user_id: "manager".into(),
        session_id: "manager-test".into(),
        role_code: "HR_ADMIN".into(),
        permissions: permissions_for_role("HR_ADMIN"),
        data_scope: DataScope::All,
        org_id: None,
        employee_id: None,
        authz_version: 1,
        correlation_id: Uuid::new_v4(),
    };
    let current = write::reload(&mut tx, &admin, RowLock::Share, permissions_for_role)
        .await
        .unwrap()
        .unwrap();
    assert!(require_manager(&admin, &current, true).is_ok());
    sqlx::query("UPDATE app_users SET role_code='ORG_MANAGER' WHERE id=$1")
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    let limited = write::reload(&mut tx, &admin, RowLock::NoKeyUpdate, permissions_for_role)
        .await
        .unwrap()
        .unwrap();
    for writing in [false, true] {
        assert_eq!(
            require_manager(&admin, &limited, writing)
                .unwrap_err()
                .status,
            403
        );
        assert_eq!(
            require_manager(&limited, &current, writing)
                .unwrap_err()
                .status,
            403
        );
    }
    tx.rollback().await.unwrap();
}
