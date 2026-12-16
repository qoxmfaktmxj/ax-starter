//! 조직 업무 검증과 커널의 공용 필드 검사.

use ax_auth::policy::{Field, for_role};
use ax_kernel::actor::Actor;
pub(crate) use ax_kernel::{
    validate::{nested, not_object, optional, parse_id, upper_code},
    version::next as next_version,
};

/// 사번 정규식 원문(`employeeValues.shape.employeeNo`).
pub(crate) const EMPLOYEE_NO: &str = "/^[A-Z0-9-]{1,20}$/";

/// TS `ctx.fieldGrants[field]?.write`.
pub(crate) fn can_write(actor: &Actor, field: Field) -> bool {
    for_role(&actor.role_code)
        .field_grants
        .get(&field)
        .is_some_and(|grant| grant.write)
}

/// `/^[A-Z0-9-]{1,20}$/`.
pub(crate) fn is_employee_no(text: &str) -> bool {
    (1..=20).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'-')
}
