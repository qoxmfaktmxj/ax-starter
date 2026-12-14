//! TS `packages/server/payroll-profiles/basis.ts:9-17` `currentPayrollSalaryColumn`.

/// 바깥 질의의 `employees` 행에 적용 중인 월 급여(급여 기준 이력 중 오늘과 퇴직일 중 이른 날까지 시작한
/// 가장 늦은 ACTIVE 행). `$tz`는 업무 시간대(`ax_kernel::time::BUSINESS_TIME_ZONE`)를 묶을 바인드 번호로
/// 호출 측이 바꾼다. 결과는 numeric이고 TS(node-postgres)처럼 문자열로 읽으려면 `::text`를 붙인다.
pub fn current_salary_sql() -> &'static str {
    r#"(
    select "payroll_profiles"."monthly_salary" from "payroll_profiles"
    where "payroll_profiles"."employee_id" = "employees"."id" and "payroll_profiles"."status" = 'ACTIVE'
      and "payroll_profiles"."effective_from" <= least((current_timestamp at time zone $tz)::date, "employees"."retired_on")
    order by "payroll_profiles"."effective_from" desc limit 1
  )"#
}
