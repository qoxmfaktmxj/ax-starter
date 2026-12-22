use std::collections::BTreeSet;

use ax_kernel::{
    rules::{DocumentKind, document_number, like_contains, spreadsheet_text},
    time::business_date,
};
use time::macros::{date, datetime};

#[test]
fn document_number_uses_prefix_and_eight_digits() {
    assert_eq!(
        document_number(DocumentKind::PurchaseOrder, 12),
        "PO-00000012"
    );
    assert_eq!(
        document_number(DocumentKind::PurchaseReturn, 7),
        "PR-00000007"
    );
    assert_eq!(
        document_number(DocumentKind::Journal, 123_456_789),
        "JV-123456789"
    );
}

#[test]
fn document_prefixes_are_unique() {
    let prefixes: BTreeSet<&str> = DocumentKind::ALL.iter().map(|kind| kind.prefix()).collect();
    assert_eq!(prefixes.len(), DocumentKind::ALL.len());
}

#[test]
fn like_contains_escapes_wildcards() {
    assert_eq!(like_contains("E0%1_\\"), "%E0\\%1\\_\\\\%");
    assert_eq!(like_contains("홍길동"), "%홍길동%");
}

#[test]
fn spreadsheet_text_quotes_formula_starts() {
    for value in ["=1+1", "+82", "-3", "@SUM(A1)", "\tx", "\rx", "\nx"] {
        assert_eq!(spreadsheet_text(Some(value)), format!("'{value}"));
    }
}

#[test]
fn spreadsheet_text_keeps_plain_and_empty_values() {
    assert_eq!(spreadsheet_text(Some("홍길동")), "홍길동");
    assert_eq!(spreadsheet_text(Some("")), "");
    assert_eq!(spreadsheet_text(None), "");
}

#[test]
fn business_date_uses_seoul_calendar() {
    assert_eq!(
        business_date(datetime!(2026-12-31 15:00:00 UTC)),
        date!(2027 - 01 - 01)
    );
    assert_eq!(
        business_date(datetime!(2026-12-31 14:59:59 UTC)),
        date!(2026 - 12 - 31)
    );
}
