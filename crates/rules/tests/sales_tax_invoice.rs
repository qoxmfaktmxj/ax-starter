use ax_rules::sales_tax_invoice::{Amendment::*, *};

fn chain(supply: i128, vat: i128) -> TaxInvoiceChain {
    TaxInvoiceChain { supply, vat }
}
fn row(supply: i128, vat: i128, corrected: bool) -> Planned {
    Planned {
        supply,
        vat,
        corrected,
    }
}

#[test]
fn vat_truncates_toward_zero_for_each_document() {
    for (supply, vat) in [
        (200, 20),
        (205, 20),
        (209, 20),
        (9, 0),
        (0, 0),
        (-5, 0),
        (-15, -1),
        (-200, -20),
        (9_999_999_999_999_999, 999_999_999_999_999),
    ] {
        assert_eq!(tax_invoice_vat(supply), vat);
    }
    assert_eq!(expected_tax_invoice_vat(200, &[]), 20);
    assert_eq!(expected_tax_invoice_vat(200, &[50]), 15);
    assert_eq!(expected_tax_invoice_vat(200, &[5]), 20);
    assert_eq!(expected_tax_invoice_vat(205, &[15, 15]), 18);
}

#[test]
fn returns_require_a_positive_credit_within_the_remaining_supply() {
    let plan = |credit| plan_tax_invoice_amendment(chain(200, 20), 200, Return(credit));
    assert_eq!(plan(Some(50)), Ok(vec![row(-50, -5, false)]));
    for credit in [None, Some(0), Some(-1)] {
        assert_eq!(plan(credit), Err("환입은 연결할 반품 크레딧을 선택하세요."));
    }
    assert_eq!(
        plan_tax_invoice_amendment(chain(30, 3), 200, Return(Some(50))),
        Err("환입 금액이 남은 공급가액을 초과합니다.")
    );
}

#[test]
fn cancellation_and_correction_reverse_the_recorded_vat() {
    let original = chain(195, 20);
    assert_eq!(
        plan_tax_invoice_amendment(original, 200, ContractCancel),
        Ok(vec![row(-195, -20, false)])
    );
    assert_eq!(
        plan_tax_invoice_amendment(original, 200, ErrorCorrection),
        Ok(vec![row(-195, -20, false), row(195, 20, true)])
    );
    for reason in [ContractCancel, ErrorCorrection] {
        assert_eq!(
            plan_tax_invoice_amendment(chain(0, 0), 200, reason),
            Err("취소할 공급가액이 남아 있지 않습니다.")
        );
    }
}

#[test]
fn price_changes_require_nonzero_amount_and_valid_cumulative_balance() {
    let plan = |base, change| plan_tax_invoice_amendment(base, 200, PriceChange(change));
    assert_eq!(
        plan(chain(200, 20), Some(-30)),
        Ok(vec![row(-30, -3, false)])
    );
    assert_eq!(plan(chain(170, 17), Some(30)), Ok(vec![row(30, 3, false)]));
    for change in [None, Some(0)] {
        assert_eq!(
            plan(chain(200, 20), change),
            Err("변동 공급가액을 입력하세요.")
        );
    }
    for change in [1, -201] {
        assert_eq!(
            plan(chain(200, 20), Some(change)),
            Err("수정 후 공급가액은 0원 이상, 청구 공급가액 이하여야 합니다.")
        );
    }
    for (supply, vat, valid) in [
        (0, 0, true),
        (200, 20, true),
        (-1, 0, false),
        (201, 20, false),
        (100, -1, false),
    ] {
        assert_eq!(tax_invoice_chain_within(chain(supply, vat), 200), valid);
    }
}

#[test]
fn reconciliation_distinguishes_missing_and_fully_credited_invoices() {
    let result = tax_invoice_reconciliation(200, &[50], chain(150, 15));
    assert_eq!(
        result,
        Reconciliation {
            expected_supply: 150,
            expected_vat: 15,
            supply_difference: 0,
            vat_difference: 0,
            status: "MATCHED"
        }
    );
    let result = tax_invoice_reconciliation(200, &[50], chain(200, 20));
    assert_eq!(
        (
            result.status,
            result.supply_difference,
            result.vat_difference
        ),
        ("MISMATCH", 50, 5)
    );
    let result = tax_invoice_reconciliation(200, &[], chain(0, 0));
    assert_eq!((result.status, result.supply_difference), ("MISSING", -200));
    assert_eq!(
        tax_invoice_reconciliation(200, &[200], chain(0, 0)).status,
        "MATCHED"
    );
}
