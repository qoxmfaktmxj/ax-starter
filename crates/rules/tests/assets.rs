use ax_rules::assets::{depreciation_date, depreciation_through};
use time::macros::date;

#[test]
fn starts_in_available_month_and_preserves_residual() {
    assert_eq!(depreciation_date(date!(2024 - 02 - 29), 1), "2024-02-29");
    assert_eq!(depreciation_date(date!(2024 - 12 - 19), 2), "2025-01-31");
    assert_eq!(depreciation_date(date!(2025 - 02 - 01), 1), "2025-02-28");
    assert_eq!(depreciation_date(date!(2096 - 03 - 01), 48), "2100-02-28");
    let total = |period| depreciation_through(10001, 1, 3, period);
    assert_eq!(
        [1, 2, 3].map(|p| total(p) - total(p - 1)),
        [3333, 3333, 3334]
    );
}

#[test]
fn exact_won_for_large_and_zero_charges() {
    assert_eq!(
        depreciation_through(9_999_999_999_999_999, 1, 60, 60),
        9_999_999_999_999_998
    );
    assert_eq!(
        depreciation_through(9_999_999_999_999_999, 1, 600, 600),
        9_999_999_999_999_998
    );
    assert_eq!(depreciation_through(10, 10, 12, 1), 0);
    assert_eq!(depreciation_through(1, 0, 12, 11), 0);
    assert_eq!(depreciation_through(1, 0, 12, 12), 1);
}
