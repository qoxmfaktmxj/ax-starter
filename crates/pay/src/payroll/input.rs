//! 급여 명령. 필드 순서는 packages/contracts/payroll.ts의 Zod 결과 순서다.
use super::withholding::WithholdingInputs;
use ax_kernel::{
    ApiProblem,
    validate::{Fields, js_trim, optional},
};
use ax_rules::payroll_tax::whole_won;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use utoipa::ToSchema;

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", tag = "action", deny_unknown_fields)]
pub(super) enum PayrollCommand {
    SaveInsuranceNotice(SaveInsuranceNotice),
    SaveItem(SavePayrollItem),
    Calculate(Box<CalculatePayroll>),
    Finalize(FinalizePayroll),
    FinalizeBatch(FinalizePayrollBatch),
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollInsuranceAdjustment {
    pub source_month: String,
    pub amount: String,
    pub reference: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct SaveInsuranceNotice {
    pub employee_no: String,
    pub month: String,
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(pattern = "^(pension|health|longTermCare|employment)$")]
    pub kind: String,
    #[schema(required = true, minimum = 1)]
    pub row_version: Option<i64>,
    #[schema(required = true)]
    pub basis_amount: Option<String>,
    pub reference: String,
    pub ordinary_amount: String,
    #[schema(max_items = 24)]
    pub adjustments: Vec<PayrollInsuranceAdjustment>,
    pub confirmed: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct SavePayrollItem {
    #[schema(format = Uuid)]
    pub request_id: String,
    pub employee_no: String,
    pub code: String,
    pub name: String,
    #[schema(pattern = "^(earning|companyDeduction|statutoryDeduction)$")]
    pub kind: String,
    pub enabled: bool,
    #[schema(required = true, minimum = 1)]
    pub row_version: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type=Option<String>)]
    pub account_code: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type=Option<String>)]
    pub non_taxable: Option<Option<String>>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SalaryProration {
    pub version: String,
    pub amount: String,
    pub reference: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ManualWithholding {
    pub inputs: WithholdingInputs,
    pub item_code: String,
    pub expected_tax: String,
    pub source_sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub local_tax_item_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub override_reason: Option<String>,
}
#[derive(Debug, Serialize, ToSchema)]
#[serde(untagged)]
pub(super) enum PayrollWithholding {
    Manual(ManualWithholding),
    #[serde(rename_all = "camelCase")]
    Profile {
        #[schema(pattern = "^profile$")]
        source: String,
        item_code: String,
        local_tax_item_code: String,
    },
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct InsuranceSelection {
    #[schema(format = Uuid)]
    pub notice_id: String,
    pub item_code: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct PayrollAmount {
    pub code: String,
    pub amount: String,
    pub reason: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct CalculatePayroll {
    pub employee_no: String,
    pub month: String,
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Date)]
    pub pay_date: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub salary_basis_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub salary_proration: Option<SalaryProration>,
    pub statutory_verification: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub withholding: Option<PayrollWithholding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, max_items = 4)]
    pub insurance: Option<Vec<InsuranceSelection>>,
    #[schema(required = true, minimum = 1)]
    pub row_version: Option<i64>,
    #[schema(max_items = 50)]
    pub amounts: Vec<PayrollAmount>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct FinalizePayroll {
    pub employee_no: String,
    pub month: String,
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(minimum = 1)]
    pub row_version: i64,
    pub reviewed: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PayrollBatchRow {
    pub employee_no: String,
    #[schema(minimum = 1)]
    pub row_version: i64,
    pub reviewed: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct FinalizePayrollBatch {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub org_id: String,
    pub month: String,
    #[schema(min_items = 1, max_items = 20)]
    pub rows: Vec<PayrollBatchRow>,
}

pub(super) fn month(text: &str) -> Option<String> {
    super::pay_schedule::valid_month(text).then(|| text.to_owned())
}

fn digest(text: &str) -> Option<String> {
    (text.len() == 64 && text.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f')))
        .then(|| text.to_owned())
}
fn amount(text: &str) -> Option<String> {
    whole_won(text, 14).then(|| text.to_owned())
}
fn positive(text: &str) -> Option<String> {
    amount(text).filter(|s| s != "0")
}
fn item_code(text: &str) -> Option<String> {
    ((2..=24).contains(&text.len())
        && text.as_bytes()[0].is_ascii_uppercase()
        && text
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_'))
    .then(|| text.to_owned())
}
fn code(text: &str) -> Option<String> {
    item_code(js_trim(text)).filter(|s| s != "BASE" && !s.starts_with("BENEFIT_"))
}

fn nullable<T>(value: &Value, key: &str, read: impl FnOnce() -> Option<T>) -> Option<Option<T>> {
    optional(!value.get(key)?.is_null(), read)
}

fn object<T>(
    v: &Value,
    keys: &[&str],
    read: impl FnOnce(&mut Fields<'_>) -> Option<T>,
) -> Option<T> {
    let mut f = Fields::new(v.as_object()?);
    f.strict(keys);
    let result = read(&mut f)?;
    (!f.failed()).then_some(result)
}

fn adjustment(value: &Value) -> Option<PayrollInsuranceAdjustment> {
    object(value, &["sourceMonth", "amount", "reference"], |f| {
        let text = f.string("amount")?;
        positive(text.strip_prefix('-').unwrap_or(text))?;
        Some(PayrollInsuranceAdjustment {
            source_month: month(f.string("sourceMonth")?)?,
            amount: text.to_owned(),
            reference: f.trimmed("reference", 1, 160)?,
        })
    })
}
fn batch_row(value: &Value) -> Option<PayrollBatchRow> {
    object(value, &["employeeNo", "rowVersion", "reviewed"], |f| {
        Some(PayrollBatchRow {
            employee_no: f.trimmed("employeeNo", 1, 20)?,
            row_version: f.positive("rowVersion", None)?,
            reviewed: value["reviewed"].as_bool().filter(|v| *v)?,
        })
    })
}
fn line(value: &Value) -> Option<PayrollAmount> {
    object(value, &["code", "amount", "reason"], |f| {
        Some(PayrollAmount {
            code: code(f.string("code")?)?,
            amount: positive(f.string("amount")?)?,
            reason: f.trimmed("reason", 1, 200)?,
        })
    })
}
fn proration(value: &Value) -> Option<SalaryProration> {
    object(value, &["version", "amount", "reference"], |f| {
        Some(SalaryProration {
            version: digest(f.string("version")?)?,
            amount: positive(f.string("amount")?)?,
            reference: f.trimmed("reference", 1, 200)?,
        })
    })
}
fn selection(value: &Value) -> Option<InsuranceSelection> {
    object(value, &["noticeId", "itemCode"], |f| {
        Some(InsuranceSelection {
            notice_id: f.uuid("noticeId")?,
            item_code: item_code(f.string("itemCode")?)?,
        })
    })
}
fn withholding(v: &Value) -> Option<PayrollWithholding> {
    if v["source"] == "profile" {
        return object(v, &["source", "itemCode", "localTaxItemCode"], |f| {
            Some(PayrollWithholding::Profile {
                source: "profile".into(),
                item_code: item_code(f.string("itemCode")?)?,
                local_tax_item_code: item_code(f.string("localTaxItemCode")?)?,
            })
        });
    }
    object(
        v,
        &[
            "inputs",
            "itemCode",
            "expectedTax",
            "sourceSha256",
            "localTaxItemCode",
            "overrideReason",
        ],
        |f| {
            Some(PayrollWithholding::Manual(ManualWithholding {
                inputs: WithholdingInputs::parse(&v["inputs"])?,
                item_code: item_code(f.string("itemCode")?)?,
                expected_tax: amount(f.string("expectedTax")?)?,
                source_sha256: digest(f.string("sourceSha256")?)?,
                local_tax_item_code: optional(v.get("localTaxItemCode").is_some(), || {
                    item_code(f.string("localTaxItemCode")?)
                })?,
                override_reason: optional(v.get("overrideReason").is_some(), || {
                    f.trimmed("overrideReason", 1, 200)
                })?,
            }))
        },
    )
}

impl PayrollCommand {
    pub fn parse(v: &Value) -> Result<Self, ApiProblem> {
        Self::validated(v).ok_or_else(|| ApiProblem::invalid("급여 입력 내용을 확인하세요. 계산에는 법정 공제 검증 근거, 확정에는 검토 확인이 필요합니다."))
    }

    fn validated(v: &Value) -> Option<Self> {
        let obj = v.as_object()?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId")?;
        let action = f.string("action")?;
        if action == "finalizeBatch" {
            f.strict(&["action", "requestId", "orgId", "month", "rows"]);
            let rows = f
                .array("rows", 1, 20)?
                .iter()
                .map(batch_row)
                .collect::<Option<Vec<_>>>()?;
            if rows
                .iter()
                .map(|r| &r.employee_no)
                .collect::<HashSet<_>>()
                .len()
                != rows.len()
            {
                return None;
            }
            let data = FinalizePayrollBatch {
                request_id,
                org_id: f.uuid("orgId")?,
                month: month(f.string("month")?)?,
                rows,
            };
            return (!f.failed()).then_some(Self::FinalizeBatch(data));
        }
        let employee_no = f.trimmed("employeeNo", 1, 20)?;
        let row_version = nullable(v, "rowVersion", || f.positive("rowVersion", None))?;
        let cmd = match action {
            "saveItem" => {
                f.strict(&[
                    "action",
                    "requestId",
                    "employeeNo",
                    "code",
                    "name",
                    "kind",
                    "enabled",
                    "rowVersion",
                    "accountCode",
                    "nonTaxable",
                ]);
                let account_code = optional(obj.contains_key("accountCode"), || {
                    nullable(v, "accountCode", || {
                        let text = js_trim(f.string("accountCode")?);
                        ((3..=12).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit()))
                            .then(|| text.to_owned())
                    })
                })?;
                let non_taxable = optional(obj.contains_key("nonTaxable"), || {
                    nullable(v, "nonTaxable", || {
                        (v["nonTaxable"] == "MEAL").then(|| "MEAL".to_owned())
                    })
                })?;
                Self::SaveItem(SavePayrollItem {
                    request_id,
                    employee_no,
                    code: code(f.string("code")?)?,
                    name: f.trimmed("name", 1, 60)?,
                    kind: f
                        .one_of(
                            "kind",
                            &["earning", "companyDeduction", "statutoryDeduction"],
                        )?
                        .to_owned(),
                    enabled: v["enabled"].as_bool()?,
                    row_version,
                    account_code,
                    non_taxable,
                })
            }
            "saveInsuranceNotice" => {
                f.strict(&[
                    "action",
                    "employeeNo",
                    "month",
                    "requestId",
                    "kind",
                    "rowVersion",
                    "basisAmount",
                    "reference",
                    "ordinaryAmount",
                    "adjustments",
                    "confirmed",
                ]);
                let adjustments = f
                    .array("adjustments", 0, 24)?
                    .iter()
                    .map(adjustment)
                    .collect::<Option<Vec<_>>>()?;
                if adjustments
                    .iter()
                    .map(|a| (&a.source_month, &a.reference))
                    .collect::<HashSet<_>>()
                    .len()
                    != adjustments.len()
                {
                    return None;
                }
                Self::SaveInsuranceNotice(SaveInsuranceNotice {
                    employee_no,
                    month: month(f.string("month")?)?,
                    request_id,
                    kind: f
                        .one_of("kind", &["pension", "health", "longTermCare", "employment"])?
                        .to_owned(),
                    row_version,
                    basis_amount: nullable(v, "basisAmount", || amount(f.string("basisAmount")?))?,
                    reference: f.trimmed("reference", 1, 160)?,
                    ordinary_amount: amount(f.string("ordinaryAmount")?)?,
                    adjustments,
                    confirmed: v["confirmed"].as_bool().filter(|v| *v)?,
                })
            }
            "calculate" => {
                f.strict(&[
                    "action",
                    "employeeNo",
                    "month",
                    "requestId",
                    "payDate",
                    "salaryBasisVersion",
                    "salaryProration",
                    "statutoryVerification",
                    "withholding",
                    "insurance",
                    "rowVersion",
                    "amounts",
                ]);
                Self::Calculate(Box::new(CalculatePayroll {
                    employee_no,
                    month: month(f.string("month")?)?,
                    request_id,
                    pay_date: f.iso_date("payDate")?,
                    salary_basis_version: optional(obj.contains_key("salaryBasisVersion"), || {
                        digest(f.string("salaryBasisVersion")?)
                    })?,
                    salary_proration: optional(obj.contains_key("salaryProration"), || {
                        proration(&v["salaryProration"])
                    })?,
                    statutory_verification: f.trimmed("statutoryVerification", 0, 200)?,
                    withholding: optional(obj.contains_key("withholding"), || {
                        withholding(&v["withholding"])
                    })?,
                    insurance: optional(obj.contains_key("insurance"), || {
                        f.array("insurance", 0, 4)?
                            .iter()
                            .map(selection)
                            .collect::<Option<Vec<_>>>()
                    })?,
                    row_version,
                    amounts: f
                        .array("amounts", 0, 50)?
                        .iter()
                        .map(line)
                        .collect::<Option<Vec<_>>>()?,
                }))
            }
            "finalize" => {
                f.strict(&[
                    "action",
                    "employeeNo",
                    "month",
                    "requestId",
                    "rowVersion",
                    "reviewed",
                ]);
                Self::Finalize(FinalizePayroll {
                    employee_no,
                    month: month(f.string("month")?)?,
                    request_id,
                    row_version: row_version?,
                    reviewed: v["reviewed"].as_bool().filter(|v| *v)?,
                })
            }
            _ => return None,
        };
        (!f.failed()).then_some(cmd)
    }

    pub fn metadata(&self) -> (&'static str, &str, &'static [&'static str]) {
        match self {
            Self::SaveInsuranceNotice(c) => (
                "payroll.saveInsuranceNotice",
                &c.request_id,
                &["insuranceBasis", "insuranceNotice"],
            ),
            Self::SaveItem(c) => ("payroll.saveItem", &c.request_id, &["payrollItem"]),
            Self::Calculate(c) => ("payroll.calculate", &c.request_id, &["payrollStatus"]),
            Self::Finalize(c) => ("payroll.finalize", &c.request_id, &["payrollStatus"]),
            Self::FinalizeBatch(c) => ("payroll.finalizeBatch", &c.request_id, &["payrollStatus"]),
        }
    }
}
