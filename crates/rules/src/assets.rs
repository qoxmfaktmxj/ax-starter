//! 월별 정액상각. TS packages/core/assets.ts.
use time::{Date, Month};

/// 누계액의 차이를 회차별 상각액으로 사용해 마지막 회차에 절사 잔액까지 반영한다.
pub fn depreciation_through(cost: i128, residual: i128, months: i32, period: i32) -> i128 {
    ((cost - residual) * i128::from(period)) / i128::from(months)
}

/// 사용 개시월을 첫 회차로 계산한다. JS Date의 ISO 연도 확장도 원문처럼 10자리까지만 남긴다.
pub fn depreciation_date(available: Date, period: i32) -> String {
    let ordinal = available.year() * 12 + i32::from(u8::from(available.month())) - 1 + period - 1;
    let year = ordinal.div_euclid(12);
    let month = (ordinal.rem_euclid(12) + 1) as u8;
    if year > 9999 {
        return format!("+{year:06}-{month:02}");
    }
    let last = Month::try_from(month).map_or(31, |m| m.length(year));
    format!("{year:04}-{month:02}-{last:02}")
}
