//! 근무표, 근무 달력과 휴가 계약의 공통 입력 검사.
use ax_kernel::validate::{Fields, is_iso_date};
use serde_json::{Map, Value};

pub(crate) fn clock(f: &mut Fields<'_>, key: &str) -> Option<String> {
    f.pattern(
        key,
        |s| {
            matches!(
                s.as_bytes(),
                [b'0'..=b'1', b'0'..=b'9', b':', b'0'..=b'5', b'0'..=b'9']
                    | [b'2', b'0'..=b'3', b':', b'0'..=b'5', b'0'..=b'9']
            )
        },
        r"/^(?:[01]\d|2[0-3]):[0-5]\d$/",
    )
}

pub(crate) fn day_offset(
    f: &mut Fields<'_>,
    object: &Map<String, Value>,
    key: &str,
) -> Option<Option<u8>> {
    match object.get(key) {
        None => Some(None),
        Some(v) => match v.as_f64() {
            Some(0.0) => Some(Some(0)),
            Some(1.0) => Some(Some(1)),
            _ => {
                f.abort(key, "Invalid input");
                None
            }
        },
    }
}

pub(crate) fn is_month(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && matches!(
            (bytes[5], bytes[6]),
            (b'0', b'1'..=b'9') | (b'1', b'0'..=b'2')
        )
}

/// 근무일 범위(TS `day`, contracts/day-work.ts:5): ISO 날짜이고 1900-01-01..=9998-12-31.
fn is_work_date(text: &str) -> bool {
    is_iso_date(text) && ("1900-01-01"..="9998-12-31").contains(&text)
}

/// `z.iso.date().refine((d) => d >= "1900-01-01" && d <= "9998-12-31")`. 형식 오류와 범위 오류는 따로 쌓인다
/// (빈 문자열은 둘 다).
pub(crate) fn work_date(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let value = f.string(key)?;
    check_date(value, |message| f.fail(key, message));
    Some(value.to_owned())
}

pub(crate) fn check_date(value: &str, mut fail: impl FnMut(&'static str)) {
    if !is_iso_date(value) {
        fail("Invalid ISO date");
    }
    if !("1900-01-01"..="9998-12-31").contains(&value) {
        fail("Invalid input");
    }
}

/// `workCalendarMonth`: `z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)`과 `<month>-01`이 근무일인지 보는 refine.
/// 두 실패는 따로 쌓인다.
pub(crate) fn work_month(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let value = f.string(key)?;
    let mut ok = true;
    if !is_month(value) {
        f.fail(
            key,
            r"Invalid string: must match pattern /^\d{4}-(0[1-9]|1[0-2])$/",
        );
        ok = false;
    }
    if !is_work_date(&format!("{value}-01")) {
        f.fail(key, "Invalid input");
        ok = false;
    }
    ok.then(|| value.to_owned())
}
