#![allow(clippy::unwrap_used)]
use ax_pay::payroll::payout::{PayrollPayout, report::render};
use calamine::{Data, Reader, Xlsx};
use serde_json::json;
use std::io::Cursor;

#[test]
fn payout_cells_preserve_text_and_won_precision() {
    let gross = "1000000000000000";
    let net = "999999999999999";
    let report:PayrollPayout=serde_json::from_value(json!({
        "organization":{"id":"11111111-1111-4111-8111-111111111111","code":"=ORG","name":"+조직"},
        "month":"2026-11","version":"0".repeat(64),"page":1,"hasNext":false,"mayDownload":true,
        "totals":{"count":1,"gross":gross,"deductions":"1","net":net,"ledgerPayable":net,"unmatched":0},
        "rows":[{"employeeNo":"@E1","employeeName":"=HYPERLINK(\"http://example.invalid\")",
            "payDate":"2026-11-25","gross":gross,"deductions":"1","net":net,"journalNo":"JV-00000001",
            "postingDate":"2026-11-25","ledgerPayable":net,"reconciliation":"matched"}]
    })).unwrap();
    let mut book = Xlsx::new(Cursor::new(render(&report).unwrap())).unwrap();
    let title = "급여 지급 대사표";
    assert!(
        book.worksheet_formula(title)
            .unwrap()
            .used_cells()
            .next()
            .is_none()
    );
    let cells = book.worksheet_range(title).unwrap();
    for (pos, text) in [
        ((1, 3), "'=ORG"),
        ((1, 5), "'+조직"),
        ((8, 0), "'@E1"),
        ((8, 1), "'=HYPERLINK(\"http://example.invalid\")"),
        ((5, 1), gross),
        ((8, 3), gross),
        ((8, 9), "일치"),
    ] {
        assert_eq!(cells.get_value(pos), Some(&Data::String(text.into())));
    }
    for pos in [(5, 3), (8, 5), (8, 8)] {
        assert_eq!(cells.get_value(pos), Some(&Data::Float(999999999999999.0)));
    }
}
