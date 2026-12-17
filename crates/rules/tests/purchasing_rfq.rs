#![allow(clippy::unwrap_used)]
use ax_rules::purchasing_rfq::*;
use serde_json::json;

fn requested() -> [RfqLine; 2] {
    [
        RfqLine {
            source_line_id: "a".into(),
            quantity: 10,
        },
        RfqLine {
            source_line_id: "b".into(),
            quantity: 4,
        },
    ]
}
fn price(id: &str, price: &str, days: i32) -> RfqQuoteLine {
    RfqQuoteLine {
        source_line_id: id.into(),
        unit_price: price.into(),
        lead_time_days: days,
    }
}

#[test]
fn valid_quotes_compete_by_total_and_line_price() {
    let first = [price("a", "100", 7), price("b", "500", 3)];
    let second = [price("b", "600", 10), price("a", "90", 14)];
    let old = [price("a", "80", 5), price("b", "400", 5)];
    let quotes = [
        Quote {
            id: "q1",
            valid_until: "2026-12-11",
            lines: &first,
        },
        Quote {
            id: "q2",
            valid_until: "2026-12-31",
            lines: &second,
        },
        Quote {
            id: "q3",
            valid_until: "2026-12-01",
            lines: &old,
        },
    ];
    let result = compare_quotes(&requested(), &quotes, "2026-12-11").unwrap();
    assert_eq!(
        json!(result),
        json!({
            "lowestTotal":"3000",
            "quotes":[
                {"id":"q1","total":"3000","expired":false,"lowest":true,"leadTimeDays":7,"amounts":["1000","2000"]},
                {"id":"q2","total":"3300","expired":false,"lowest":false,"leadTimeDays":14,"amounts":["900","2400"]},
                {"id":"q3","total":"2400","expired":true,"lowest":false,"leadTimeDays":5,"amounts":["800","1600"]}
            ],
            "lines":[{"sourceLineId":"a","lowestQuoteIds":["q2"]},{"sourceLineId":"b","lowestQuoteIds":["q1"]}]
        })
    );
    assert_eq!(quote_selection(&result, "q1", None), Ok(()));
    assert_eq!(
        quote_selection(&result, "q2", Some("  ")),
        Err(SelectionError::ReasonRequired)
    );
    assert_eq!(quote_selection(&result, "q2", Some("납기 검토")), Ok(()));
    assert_eq!(
        quote_selection(&result, "q3", None),
        Err(SelectionError::Expired)
    );
    assert_eq!(
        quote_selection(&result, "q4", None),
        Err(SelectionError::NotFound)
    );
    let expired = compare_quotes(&requested(), &quotes, "2027-01-01").unwrap();
    assert!(expired.lowest_total.is_none());
    assert!(
        expired
            .lines
            .iter()
            .all(|line| line.lowest_quote_ids.is_empty())
    );
}

#[test]
fn ties_and_invalid_quote_shapes() {
    let first = [price("a", "100", 1), price("b", "500", 1)];
    let second = [price("a", "150", 1), price("b", "375", 1)];
    let result = compare_quotes(
        &requested(),
        &[
            Quote {
                id: "q1",
                valid_until: "2026-12-31",
                lines: &first,
            },
            Quote {
                id: "q2",
                valid_until: "2026-12-31",
                lines: &second,
            },
        ],
        "2026-12-11",
    )
    .unwrap();
    assert_eq!(result.lowest_total.as_deref(), Some("3000"));
    assert!(result.quotes.iter().all(|row| row.lowest));
    for lines in [
        vec![first[0].clone()],
        vec![first[0].clone(), first[0].clone()],
        vec![first[0].clone(), price("c", "500", 1)],
    ] {
        assert!(
            compare_quotes(
                &requested(),
                &[Quote {
                    id: "q",
                    valid_until: "2026-12-31",
                    lines: &lines
                }],
                "2026-12-11"
            )
            .is_err()
        );
    }
}

#[test]
fn quote_product_preserves_full_precision() {
    let lines = [RfqLine {
        source_line_id: "a".into(),
        quantity: i32::MAX,
    }];
    let prices = [price("a", "999999999999", 365)];
    let quote = Quote {
        id: "q",
        valid_until: "2026-12-31",
        lines: &prices,
    };
    let result = compare_quotes(&lines, &[quote], "2026-12-31").unwrap();
    assert_eq!(
        result.lowest_total.as_deref(),
        Some("2147483646997852516353")
    );
}

#[test]
fn cumulative_returns_recover_the_original_cost() {
    assert_eq!(
        [0, 1, 2].map(|p| receipt_return_cost(100, 3, p, 1)),
        [33, 34, 33]
    );
    assert_eq!(receipt_return_cost(1000, 10, 0, 3), 300);
    assert_eq!(receipt_return_cost(1000, 10, 3, 7), 700);
    let full = 999_999_999_999_999_999_999_999i128;
    let received = i32::MAX;
    assert_eq!(
        receipt_return_cost(full, received, 0, received - 1)
            + receipt_return_cost(full, received, received - 1, 1),
        full
    );
}

#[test]
fn price_variances_and_outstanding_invoice_limits() {
    let invoiced = purchase_return_postings(3, 300, 300, Some(110), Some(1100));
    assert_eq!(
        invoiced.stock,
        StockPosting {
            clearing: 300,
            inventory: 300,
            variance: 0
        }
    );
    assert_eq!(
        invoiced.debit_note,
        Some(DebitNote {
            payable: 330,
            clearing: 300,
            variance: 30,
            applied: 330
        })
    );
    let unbilled = purchase_return_postings(2, 200, 200, None, None);
    assert_eq!(
        unbilled.stock,
        StockPosting {
            clearing: 200,
            inventory: 200,
            variance: 0
        }
    );
    assert_eq!(unbilled.debit_note, None);
    let partial = purchase_return_postings(3, 300, 290, Some(90), Some(100));
    assert_eq!(
        partial.stock,
        StockPosting {
            clearing: 300,
            inventory: 290,
            variance: 10
        }
    );
    assert_eq!(
        partial.debit_note,
        Some(DebitNote {
            payable: 270,
            clearing: 300,
            variance: -30,
            applied: 100
        })
    );
    assert_eq!(
        purchase_return_postings(3, 300, 290, Some(90), Some(0))
            .debit_note
            .unwrap()
            .applied,
        0
    );
}
