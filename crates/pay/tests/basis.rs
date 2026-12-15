#![allow(clippy::unwrap_used, clippy::expect_used, clippy::disallowed_methods)]

//! `ax_pay::payroll_profiles::basis`. TS `tests/integration/payroll-profiles.test.ts:103-269`가
//! `initializePayrollSalary`, `resolvePayrollSalary`를 직접 부르는 부분을 옮겼다(HTTP로 부를 수 없다).
//! TS 시험은 급여 기준 예약과 취소를 `changePayrollProfile`로 만든다. 그 서비스는 아직 TS라 여기서는 같은 행을
//! SQL로 넣는다(HR 출처, 예약 취소는 CANCELLED).

use std::{fs, path::Path};

use ax_kernel::{
    money::Money,
    time::{business_date, server_time},
};
use ax_org::ports::{InitialSalary, PayrollSalaryPort};
use ax_pay::{
    adapters::PayrollSalaryAdapter,
    payroll_profiles::basis::{
        SalaryResolution, SalarySegment, initialize_payroll_salary, resolve_payroll_salary,
    },
};
use serde_json::Value;
use sqlx::PgPool;
use time::{Date, Duration, macros::date};
use uuid::Uuid;

const ORG: &str = "a0000000-0000-4000-8000-000000000001";
const OTHER_ORG: &str = "a0000000-0000-4000-8000-000000000002";
const EMPLOYEE: &str = "e0000000-0000-4000-8000-000000000001";
const NEW_EMPLOYEE: &str = "e0000000-0000-4000-8000-000000000002";
const ADMIN: &str = "d0000000-0000-4000-8000-000000000001";
const NO_START: &str = "귀속기간 시작일에 효력이 있는 기본급 근거가 없습니다.";

fn id(text: &str) -> Uuid {
    text.parse().unwrap()
}

async fn setup(pool: &PgPool) {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    let journal: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("meta/_journal.json")).unwrap()).unwrap();
    for entry in journal["entries"].as_array().unwrap() {
        let file = format!("{}.sql", entry["tag"].as_str().unwrap());
        sqlx::raw_sql(&fs::read_to_string(dir.join(file)).unwrap())
            .execute(pool)
            .await
            .unwrap();
    }
    sqlx::raw_sql(&format!(
        r#"INSERT INTO organizations (id, code, name) VALUES
             ('{ORG}', 'PA', '기본급 검증 조직'), ('{OTHER_ORG}', 'PB', '외부 조직');
           INSERT INTO employees (id, employee_no, name, org_id, hire_date, monthly_salary) VALUES
             ('{EMPLOYEE}', 'PAY-A', '소급 검증 사원', '{ORG}', '2023-01-01', 99999999),
             ('{NEW_EMPLOYEE}', 'PAY-B', '등록 기준 검증 사원', '{ORG}', '2023-01-01', 3000000.50);
           INSERT INTO app_users (id, issuer, subject, role_code, data_scope)
           VALUES ('{ADMIN}', 'pay-basis', 'admin', 'HR_ADMIN', 'ALL');"#
    ))
    .execute(pool)
    .await
    .unwrap();
}

/// `changePayrollProfile` schedule이 남기는 HR 행. id를 돌려준다.
async fn schedule(pool: &PgPool, employee: &str, org: &str, from: Date, salary: &str) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO payroll_profiles
           (employee_id, org_id, created_by, monthly_salary, effective_from, source, evidence_ref, reason)
         VALUES ($1, $2, $3, $4::text::numeric, $5, 'HR', 'HR-PAY-2024', '검증 기본급') RETURNING id",
    )
    .bind(id(employee))
    .bind(id(org))
    .bind(id(ADMIN))
    .bind(salary)
    .bind(from)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn basis(pool: &PgPool, employee: &str, from: Date, to: Date) -> SalaryResolution {
    scoped(pool, employee, from, to, None).await
}

async fn scoped(
    pool: &PgPool,
    employee: &str,
    from: Date,
    to: Date,
    scope: Option<&str>,
) -> SalaryResolution {
    let mut tx = pool.begin().await.unwrap();
    let resolved = resolve_payroll_salary(&mut tx, id(employee), from, to, scope.map(id))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    resolved
}

fn basis_of(resolution: SalaryResolution) -> ax_pay::payroll_profiles::basis::SalaryBasis {
    match resolution {
        SalaryResolution::Basis(basis) => basis,
        SalaryResolution::Reason(reason) => panic!("{reason}"),
    }
}

async fn today(pool: &PgPool) -> Date {
    let mut tx = pool.begin().await.unwrap();
    let now = server_time(&mut tx).await.unwrap();
    tx.commit().await.unwrap();
    business_date(now)
}

fn month_end(day: Date) -> Date {
    let next = day.replace_day(1).unwrap() + Duration::days(32);
    next.replace_day(1).unwrap() - Duration::days(1)
}

fn money(text: &str) -> Money {
    text.parse().unwrap()
}

/// TS 시험의 basis 부분: 등록 기본급은 오늘부터이고 과거로 추정하지 않는다. 다음 달 정정은 그날부터이고,
/// 기간 안 변경은 전날까지 구간을 나눈다. 취소한 예약은 근거가 아니다.
#[sqlx::test]
async fn resolves_registration_basis_segments_and_ignores_cancelled(pool: PgPool) {
    setup(&pool).await;
    let today = today(&pool).await;
    assert_eq!(
        basis(
            &pool,
            EMPLOYEE,
            date!(2024 - 01 - 01),
            date!(2024 - 01 - 31)
        )
        .await,
        SalaryResolution::Reason(NO_START)
    );

    let mut tx = pool.begin().await.unwrap();
    let input = InitialSalary {
        employee_id: id(NEW_EMPLOYEE),
        org_id: id(ORG),
        monthly_salary: Some(money("3000000.50")),
        hire_date: date!(2023 - 01 - 01),
        actor_id: id(ADMIN),
    };
    PayrollSalaryAdapter
        .initialize(&mut tx, input)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let row: (String, String, String, String, String, Option<Uuid>) = sqlx::query_as(
        "SELECT effective_from::text, monthly_salary::text, source::text, evidence_ref, reason, created_by
         FROM payroll_profiles WHERE employee_id = $1",
    )
    .bind(id(NEW_EMPLOYEE))
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        row,
        (
            today.to_string(),
            "3000000.50".to_owned(),
            "BASELINE".to_owned(),
            "employee.registration".to_owned(),
            "사원 등록 시 확인한 기본급".to_owned(),
            Some(id(ADMIN))
        )
    );
    assert_eq!(
        basis(&pool, NEW_EMPLOYEE, today - Duration::days(30), today).await,
        SalaryResolution::Reason(NO_START)
    );
    let registered = basis_of(basis(&pool, NEW_EMPLOYEE, today, today).await);
    assert_eq!(registered.monthly_salary.to_string(), "3000000.50");
    assert_eq!(registered.effective_from, today);

    let corrected = month_end(today) + Duration::days(1);
    schedule(&pool, NEW_EMPLOYEE, ORG, corrected, "3000001.00").await;
    let still = basis_of(basis(&pool, NEW_EMPLOYEE, today, today).await);
    assert_eq!(still.monthly_salary.to_string(), "3000000.50");
    let next = basis_of(basis(&pool, NEW_EMPLOYEE, corrected, month_end(corrected)).await);
    assert_eq!(next.monthly_salary.to_string(), "3000001.00");

    let first = schedule(&pool, EMPLOYEE, ORG, date!(2024 - 03 - 01), "3000000").await;
    let second = schedule(&pool, EMPLOYEE, ORG, date!(2024 - 03 - 16), "3300000").await;
    let march = basis_of(
        basis(
            &pool,
            EMPLOYEE,
            date!(2024 - 03 - 01),
            date!(2024 - 03 - 31),
        )
        .await,
    );
    assert_eq!(march.profile_id, first);
    assert_eq!(march.row_version, 1);
    assert_eq!(
        march.segments,
        vec![
            SalarySegment {
                profile_id: first,
                row_version: 1,
                monthly_salary: money("3000000.00"),
                effective_from: date!(2024 - 03 - 01),
                from: date!(2024 - 03 - 01),
                to: date!(2024 - 03 - 15),
            },
            SalarySegment {
                profile_id: second,
                row_version: 1,
                monthly_salary: money("3300000.00"),
                effective_from: date!(2024 - 03 - 16),
                from: date!(2024 - 03 - 16),
                to: date!(2024 - 03 - 31),
            },
        ]
    );
    assert_eq!(march.segments[0].monthly_salary.to_string(), "3000000.00");
    // 기간 중간부터 보면 첫 구간은 from에서 시작한다.
    let late = basis_of(
        basis(
            &pool,
            EMPLOYEE,
            date!(2024 - 03 - 10),
            date!(2024 - 03 - 20),
        )
        .await,
    );
    assert_eq!(
        late.segments
            .iter()
            .map(|segment| (segment.from, segment.to))
            .collect::<Vec<_>>(),
        vec![
            (date!(2024 - 03 - 10), date!(2024 - 03 - 15)),
            (date!(2024 - 03 - 16), date!(2024 - 03 - 20)),
        ]
    );

    let future = today + Duration::days(40);
    let cancelled = schedule(&pool, EMPLOYEE, ORG, future, "4000000").await;
    sqlx::query(
        "UPDATE payroll_profiles SET status = 'CANCELLED', row_version = 2, cancelled_at = now(),
           cancelled_by = $2, cancellation_reason = '가상 예약 취소' WHERE id = $1",
    )
    .bind(cancelled)
    .bind(id(ADMIN))
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(
        basis_of(basis(&pool, EMPLOYEE, future, future).await).profile_id,
        second
    );
}

/// 이유: 종료일이 시작일보다 앞서면 시작일 근거가 없다. 조회 범위 밖 조직의 기본급, 0원 기본급은 이유다.
#[sqlx::test]
async fn reports_reasons_for_reversed_period_scope_and_zero(pool: PgPool) {
    setup(&pool).await;
    schedule(&pool, EMPLOYEE, ORG, date!(2024 - 03 - 01), "3000000").await;
    assert_eq!(
        basis(
            &pool,
            EMPLOYEE,
            date!(2024 - 03 - 10),
            date!(2024 - 03 - 09)
        )
        .await,
        SalaryResolution::Reason(NO_START)
    );
    let march = (date!(2024 - 03 - 01), date!(2024 - 03 - 31));
    assert!(matches!(
        scoped(&pool, EMPLOYEE, march.0, march.1, Some(ORG)).await,
        SalaryResolution::Basis(_)
    ));
    schedule(&pool, EMPLOYEE, OTHER_ORG, date!(2024 - 03 - 20), "3100000").await;
    assert_eq!(
        scoped(&pool, EMPLOYEE, march.0, march.1, Some(ORG)).await,
        SalaryResolution::Reason("조회 범위 안에서 해당 월의 급여 기준을 확인할 수 없습니다.")
    );
    assert!(matches!(
        basis(&pool, EMPLOYEE, march.0, march.1).await,
        SalaryResolution::Basis(_)
    ));
    schedule(&pool, EMPLOYEE, ORG, date!(2024 - 03 - 25), "0").await;
    assert_eq!(
        basis(&pool, EMPLOYEE, march.0, march.1).await,
        SalaryResolution::Reason("귀속기간에 적용할 양수 기본급을 확인하세요.")
    );
}

/// 등록 기본급: 급여가 없으면 남기지 않고, 입사일이 오늘보다 뒤면 입사일부터다.
#[sqlx::test]
async fn initialize_skips_missing_salary_and_uses_future_hire_date(pool: PgPool) {
    setup(&pool).await;
    let mut tx = pool.begin().await.unwrap();
    let mut input = InitialSalary {
        employee_id: id(EMPLOYEE),
        org_id: id(ORG),
        monthly_salary: None,
        hire_date: date!(2099 - 03 - 01),
        actor_id: id(ADMIN),
    };
    initialize_payroll_salary(&mut tx, input.clone())
        .await
        .unwrap();
    input.monthly_salary = Some(money("1.5"));
    initialize_payroll_salary(&mut tx, input).await.unwrap();
    tx.commit().await.unwrap();
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT effective_from::text, monthly_salary::text FROM payroll_profiles WHERE employee_id = $1",
    )
    .bind(id(EMPLOYEE))
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(rows, [("2099-03-01".to_owned(), "1.50".to_owned())]);
}
