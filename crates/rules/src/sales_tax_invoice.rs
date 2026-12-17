//! 세금계산서 발행, 수정 및 대사. 금액은 원 단위 정수다.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TaxInvoiceChain {
    pub supply: i128,
    pub vat: i128,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Amendment {
    Return(Option<i128>),
    PriceChange(Option<i128>),
    ContractCancel,
    ErrorCorrection,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Planned {
    pub supply: i128,
    pub vat: i128,
    pub corrected: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Reconciliation {
    pub expected_supply: i128,
    pub expected_vat: i128,
    pub supply_difference: i128,
    pub vat_difference: i128,
    pub status: &'static str,
}

// 음수 수정분도 0 방향으로 원 미만을 버린다.
pub fn tax_invoice_vat(supply: i128) -> i128 {
    supply / 10
}

pub fn expected_tax_invoice_vat(invoice_supply: i128, credits: &[i128]) -> i128 {
    credits
        .iter()
        .fold(tax_invoice_vat(invoice_supply), |sum, &credit| {
            sum - tax_invoice_vat(credit)
        })
}

pub fn tax_invoice_chain_within(chain: TaxInvoiceChain, cap: i128) -> bool {
    (0..=cap).contains(&chain.supply) && chain.vat >= 0
}

pub fn plan_tax_invoice_amendment(
    chain: TaxInvoiceChain,
    cap: i128,
    amendment: Amendment,
) -> Result<Vec<Planned>, &'static str> {
    let (supply, vat) = match amendment {
        Amendment::Return(credit) => {
            let amount = credit
                .filter(|&n| n > 0)
                .ok_or("환입은 연결할 반품 크레딧을 선택하세요.")?;
            if amount > chain.supply {
                return Err("환입 금액이 남은 공급가액을 초과합니다.");
            }
            (-amount, tax_invoice_vat(-amount))
        }
        Amendment::PriceChange(change) => {
            let amount = change
                .filter(|&n| n != 0)
                .ok_or("변동 공급가액을 입력하세요.")?;
            (amount, tax_invoice_vat(amount))
        }
        Amendment::ContractCancel | Amendment::ErrorCorrection if chain.supply <= 0 => {
            return Err("취소할 공급가액이 남아 있지 않습니다.");
        }
        // 해제와 정정은 발행 당시의 세액을 그대로 반대로 기재한다.
        Amendment::ContractCancel => (-chain.supply, -chain.vat),
        Amendment::ErrorCorrection => {
            return Ok(vec![
                Planned {
                    supply: -chain.supply,
                    vat: -chain.vat,
                    corrected: false,
                },
                Planned {
                    supply: chain.supply,
                    vat: chain.vat,
                    corrected: true,
                },
            ]);
        }
    };
    let after = TaxInvoiceChain {
        supply: chain.supply + supply,
        vat: chain.vat + vat,
    };
    if !tax_invoice_chain_within(after, cap) {
        return Err("수정 후 공급가액은 0원 이상, 청구 공급가액 이하여야 합니다.");
    }
    Ok(vec![Planned {
        supply,
        vat,
        corrected: false,
    }])
}

pub fn tax_invoice_reconciliation(
    invoice_supply: i128,
    credits: &[i128],
    issued: TaxInvoiceChain,
) -> Reconciliation {
    let expected_supply = invoice_supply - credits.iter().sum::<i128>();
    let expected_vat = expected_tax_invoice_vat(invoice_supply, credits);
    let supply_difference = issued.supply - expected_supply;
    let vat_difference = issued.vat - expected_vat;
    let status = if supply_difference == 0 && vat_difference == 0 {
        "MATCHED"
    } else if issued.supply == 0 && issued.vat == 0 {
        "MISSING"
    } else {
        "MISMATCH"
    };
    Reconciliation {
        expected_supply,
        expected_vat,
        supply_difference,
        vat_difference,
        status,
    }
}
