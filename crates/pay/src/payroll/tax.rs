//! 수동 조회 증빙은 멱등 조회 전에 재계산하고 조직별 과세 프로필은 새 계산에서만 확인한다.
use super::{
    dto::{LocalIncomeTaxEvidence, WithholdingEvidence},
    input::{CalculatePayroll, PayrollCommand, PayrollWithholding},
    service::conflict,
    withholding::{
        WithholdingInputs, WithholdingQuote, quote_profile_withholding, quote_withholding,
    },
};
use crate::tax_profiles::TaxProfile;
use ax_kernel::ApiProblem;
use ax_rules::{
    attendance::parse_date,
    payroll_tax::{LOCAL_INCOME_TAX_RULE, LOCAL_INCOME_TAX_SOURCE, local_income_tax},
};
use serde_json::{Value, json};

fn evidence(item_code: &str, quote: WithholdingQuote, source: &str) -> WithholdingEvidence {
    WithholdingEvidence {
        item_code: item_code.to_owned(),
        income_tax: quote.income_tax,
        rate: quote.rate,
        effective_from: quote.effective_from,
        source_sha256: quote.source_sha256,
        source_url: quote.source_url,
        source: Some(source.into()),
        override_reason: None,
        taxable_monthly: None,
        non_taxable_amount: None,
        tax_profile_id: None,
        tax_profile_row_version: None,
    }
}

pub(super) fn hash_input(
    cmd: &PayrollCommand,
) -> Result<(Value, Option<WithholdingEvidence>), ApiProblem> {
    let mut recorded = json!(cmd);
    let PayrollCommand::Calculate(input) = cmd else {
        return Ok((recorded, None));
    };
    let Some(PayrollWithholding::Manual(manual)) = &input.withholding else {
        return Ok((recorded, None));
    };
    let date = parse_date(&input.pay_date).ok_or_else(ApiProblem::internal)?;
    let quote = quote_withholding(date, &manual.inputs)?;
    if quote.income_tax != manual.expected_tax || quote.source_sha256 != manual.source_sha256 {
        return Err(conflict(
            "간이세액 결과가 변경되었습니다. 다시 조회하고 계산하세요.",
        ));
    }
    let mut tax = evidence(&manual.item_code, quote, "manual");
    tax.override_reason = manual.override_reason.clone();
    recorded["withholding"] = json!(tax);
    if let Some(local) = &manual.local_tax_item_code {
        recorded["withholding"]["localTaxItemCode"] = json!(local);
    }
    Ok((recorded, Some(tax)))
}

pub(super) fn profile_quote(
    input: &CalculatePayroll,
    profile: &TaxProfile,
    item_code: &str,
    taxable: String,
    non_taxable: String,
) -> Result<WithholdingEvidence, ApiProblem> {
    let day = parse_date(&input.pay_date).ok_or_else(ApiProblem::internal)?;
    let quote = quote_profile_withholding(
        day,
        &WithholdingInputs {
            taxable_monthly: taxable.clone(),
            family_count: profile.family_count,
            eligible_children: profile.eligible_children,
            rate: profile.rate,
            regular_resident_main: true,
        },
    )?;
    let mut tax = evidence(item_code, quote, "profile");
    tax.taxable_monthly = Some(taxable);
    tax.non_taxable_amount = Some(non_taxable);
    tax.tax_profile_id = Some(profile.id.to_string());
    tax.tax_profile_row_version = Some(profile.row_version);
    Ok(tax)
}

pub(super) fn local_quote(
    tax: &WithholdingEvidence,
    local: &str,
) -> Result<LocalIncomeTaxEvidence, ApiProblem> {
    Ok(LocalIncomeTaxEvidence {
        item_code: local.to_owned(),
        income_tax_item_code: tax.item_code.clone(),
        income_tax: tax.income_tax.clone(),
        amount: local_income_tax(&tax.income_tax).map_err(|_| ApiProblem::internal())?,
        rule: LOCAL_INCOME_TAX_RULE.to_owned(),
        source_url: LOCAL_INCOME_TAX_SOURCE.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::command;

    #[test]
    fn hashes_match_ts_call_sites() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/payroll.json"
        ))
        .unwrap();
        for (operation, count) in [
            ("payroll.saveInsuranceNotice", 4),
            ("payroll.saveItem", 6),
            ("payroll.calculate", 10),
            ("payroll.finalize", 1),
            ("payroll.finalizeBatch", 2),
        ] {
            let cases = fixture["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|op| op["operation"] == operation)
                .unwrap()["cases"]
                .as_array()
                .unwrap();
            assert_eq!(cases.len(), count);
            for case in cases {
                let cmd = PayrollCommand::parse(&case["body"]).unwrap();
                assert_eq!(cmd.metadata().0, operation);
                let (recorded, _) = hash_input(&cmd).unwrap();
                assert_eq!(recorded["requestId"], cmd.metadata().1);
                assert_eq!(
                    command::stringify(&recorded),
                    case["serialized"],
                    "{}",
                    case["name"]
                );
                assert_eq!(
                    command::digest(&recorded),
                    case["sha256"],
                    "{}",
                    case["name"]
                );
            }
        }
    }

    #[test]
    fn profile_requires_local_tax_and_keeps_server_values_out_of_hash() {
        let mut raw = json!({"action":"calculate","employeeNo":" E1 ","month":"2026-03","requestId":"11111111-1111-4111-8111-111111111111",
            "rowVersion":null,"payDate":"2026-03-25","statutoryVerification":"","amounts":[],
            "withholding":{"source":"profile","itemCode":"TAX"}});
        assert!(PayrollCommand::parse(&raw).is_err());
        raw["withholding"]["localTaxItemCode"] = json!("LOCAL_TAX");
        let (recorded, evidence) = hash_input(&PayrollCommand::parse(&raw).unwrap()).unwrap();
        assert!(evidence.is_none());
        assert_eq!(recorded["withholding"], raw["withholding"]);
        assert_eq!(recorded["employeeNo"], "E1");
        raw["insurance"] = Value::Null;
        assert!(PayrollCommand::parse(&raw).is_err());
    }
}
