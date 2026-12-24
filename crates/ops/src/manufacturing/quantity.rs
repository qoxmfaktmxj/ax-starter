//! 창고 수량과 로트 잔량은 백만분의 일 단위 정수로 비교한다.
//! BOM의 12자리 정수부와 6자리 소수부를 서로 곱한 36자리 중간값도 정확히 보존한다.
use super::invalid;
use ax_kernel::ApiProblem;

const SCALE: i128 = 1_000_000;

pub fn matches_decimal(text: &str, whole_limit: usize, signed: bool) -> bool {
    let value = if signed {
        text.strip_prefix('-').unwrap_or(text)
    } else {
        text
    };
    let (whole, fraction) = value
        .split_once('.')
        .map_or((value, None), |(w, f)| (w, Some(f)));
    (1..=whole_limit).contains(&whole.len())
        && whole.bytes().all(|b| b.is_ascii_digit())
        && fraction
            .is_none_or(|f| (1..=6).contains(&f.len()) && f.bytes().all(|b| b.is_ascii_digit()))
}

fn bad_quantity() -> ApiProblem {
    invalid("자재 수량은 소수점 여섯 자리 이내로 입력하세요.")
}

pub fn scaled(text: &str) -> Result<i128, ApiProblem> {
    let positive = text.strip_prefix('-').unwrap_or(text);
    let (whole, fraction) = positive.split_once('.').unwrap_or((positive, ""));
    let fraction = fraction.trim_end_matches('0');
    if whole.is_empty()
        || !whole.bytes().all(|b| b.is_ascii_digit())
        || fraction.len() > 6
        || !fraction.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(bad_quantity());
    }
    let mut value = whole
        .parse::<i128>()
        .map_err(|_| bad_quantity())?
        .checked_mul(SCALE)
        .ok_or_else(bad_quantity)?;
    if !fraction.is_empty() {
        let part = fraction.parse::<i128>().map_err(|_| bad_quantity())?
            * 10i128.pow(6 - fraction.len() as u32);
        value = value.checked_add(part).ok_or_else(bad_quantity)?;
    }
    Ok(if text.starts_with('-') { -value } else { value })
}

pub fn decimal(value: i128) -> String {
    let abs = value.unsigned_abs();
    let sign = if value < 0 { "-" } else { "" };
    let scale = SCALE as u128;
    let text = format!("{sign}{}.{:06}", abs / scale, abs % scale);
    text.trim_end_matches('0').trim_end_matches('.').to_owned()
}

pub(super) fn consumption(material: &str, units: &str) -> Result<String, ApiProblem> {
    let product = scaled(material)?
        .checked_mul(scaled(units)?)
        .ok_or_else(bad_quantity)?;
    if product % SCALE != 0 {
        return Err(bad_quantity());
    }
    Ok(decimal(-(product / SCALE)))
}

/// 이미 확정한 처리 수량에 든 자재. 수량을 되물을 수 없으므로 여섯 자리 아래는 반올림한다.
pub(crate) fn consumed(material: &str, units: i128) -> Result<i128, ApiProblem> {
    let product = scaled(material)?
        .checked_mul(units)
        .ok_or_else(bad_quantity)?;
    Ok((product + SCALE / 2) / SCALE)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    #[test]
    fn multiplication_preserves_six_places_without_rounding() {
        assert_eq!(
            consumption("999999999999.999999", "1000000").unwrap(),
            "-999999999999999999"
        );
        assert_eq!(consumption("0000.000010", "0.100000").unwrap(), "-0.000001");
        let e = consumption("999999999999.999999", "999999999999.999999").unwrap_err();
        assert_eq!(e.code, "INVALID_MANUFACTURING_INPUT");
        // 0.333333 x 98.5 = 32.8333005
        let used = consumed("0.333333", scaled("98.5").unwrap()).unwrap();
        assert_eq!(decimal(used), "32.833301");
        assert_eq!(
            decimal(scaled("999999999999999999999999.123456").unwrap()),
            "999999999999999999999999.123456"
        );
    }
}
