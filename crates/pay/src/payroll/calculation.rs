//! TS packages/server/payroll/calculation.ts의 wholeWonSalary.
pub fn whole_won_salary(salary: Option<&str>) -> Option<&str> {
    let salary = salary?;
    let whole = match salary.split_once('.') {
        None => salary,
        Some((whole, "0" | "00")) => whole,
        _ => return None,
    };
    ((1..=14).contains(&whole.len())
        && !whole.starts_with('0')
        && whole.bytes().all(|b| b.is_ascii_digit()))
    .then_some(whole)
}
