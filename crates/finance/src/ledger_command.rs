//! 은행, 고객 크레딧과 매입/정산의 요청 계약. 재인가 뒤 검증한 값을 그대로 해시한다.
use crate::{
    bank, credits,
    dto::{FinanceJournalPost, amount, date},
    settlements,
};
use ax_kernel::{
    ApiProblem,
    db::Tx,
    validate::{Fields, expect_object},
};
use serde::Serialize;
use serde_json::Value;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceBankSave {
    #[schema(format = Uuid)]
    pub account_id: String,
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Date)]
    pub transaction_date: String,
    #[schema(min_length = 1, max_length = 100)]
    pub reference: String,
    #[schema(pattern = "^(DEPOSIT|WITHDRAWAL)$")]
    pub direction: String,
    #[schema(pattern = "^[1-9][0-9]{0,15}$")]
    pub amount: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceBankMatch {
    #[serde(flatten)]
    pub base: FinanceJournalPost,
    #[schema(format = Uuid)]
    pub ledger_id: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceIssueCredit {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub return_line_id: String,
    #[schema(pattern = "^[1-9][0-9]{0,5}$")]
    pub quantity: String,
    #[schema(format = Date)]
    pub posting_date: String,
    #[schema(min_length = 1, max_length = 200)]
    pub description: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceAllocateCredit {
    #[serde(flatten)]
    pub base: FinanceJournalPost,
    #[schema(format = Uuid)]
    pub invoice_id: String,
    #[schema(minimum = 1)]
    pub invoice_row_version: i64,
    #[schema(pattern = "^[1-9][0-9]{0,15}$")]
    pub amount: String,
    #[schema(format = Date)]
    pub posting_date: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceRefundCredit {
    #[serde(flatten)]
    pub base: FinanceJournalPost,
    #[schema(format = Uuid)]
    pub bank_account_id: String,
    #[schema(pattern = "^[1-9][0-9]{0,15}$")]
    pub amount: String,
    #[schema(format = Date)]
    pub posting_date: String,
    #[schema(min_length = 1, max_length = 200)]
    pub description: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinancePurchaseInvoice {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub receipt_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, format = Uuid)]
    pub account_id: Option<String>,
    #[schema(min_length = 1, max_length = 100)]
    pub reference: String,
    #[schema(format = Date)]
    pub posting_date: String,
    #[schema(pattern = "^(0|[1-9][0-9]{0,15})$")]
    pub unit_price: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceSettle {
    #[serde(flatten)]
    pub base: FinanceJournalPost,
    #[schema(format = Date)]
    pub posting_date: String,
    #[schema(pattern = "^(0|[1-9][0-9]{0,15})$")]
    pub amount: String,
    #[schema(min_length = 1, max_length = 200)]
    pub description: String,
}

fn positive(f: &mut Fields<'_>, message: &str) -> Option<String> {
    let value = amount(f, "amount")?;
    if value == "0" {
        f.fail("amount", message);
    }
    Some(value)
}

#[derive(Clone, Copy)]
pub(crate) enum LedgerOp {
    Register,
    Match,
    Issue,
    Allocate,
    Refund,
    Invoice,
    Settle,
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum LedgerCommand {
    Register(FinanceBankSave),
    Match(FinanceBankMatch),
    Issue(FinanceIssueCredit),
    Allocate(FinanceAllocateCredit),
    Refund(FinanceRefundCredit),
    Invoice(FinancePurchaseInvoice),
    Settle(FinanceSettle),
}

impl LedgerOp {
    pub fn name(self) -> &'static str {
        match self {
            Self::Register => "finance.bank.register",
            Self::Match => "finance.bank.match",
            Self::Issue => "finance.credit.issue",
            Self::Allocate => "finance.credit.allocate",
            Self::Refund => "finance.credit.refund",
            Self::Invoice => "finance.purchase.invoice",
            Self::Settle => "finance.settle",
        }
    }
    pub fn parse(self, body: &Value) -> Result<LedgerCommand, ApiProblem> {
        let mut f = Fields::new(expect_object(body)?);
        match self {
            Self::Register => {
                let account_id = f.uuid("accountId");
                let request_id = f.uuid("requestId");
                let transaction_date = date(&mut f, "transactionDate");
                let reference = f.trimmed("reference", 1, 100);
                let direction = f
                    .one_of("direction", &["DEPOSIT", "WITHDRAWAL"])
                    .map(str::to_owned);
                let amount = positive(&mut f, "거래 금액은 0원보다 커야 합니다.");
                f.finish(|| {
                    Some(LedgerCommand::Register(FinanceBankSave {
                        account_id: account_id?,
                        request_id: request_id?,
                        transaction_date: transaction_date?,
                        reference: reference?,
                        direction: direction?,
                        amount: amount?,
                    }))
                })
            }
            Self::Match => {
                let base = FinanceJournalPost::fields(&mut f);
                let ledger_id = f.uuid("ledgerId");
                f.finish(|| {
                    Some(LedgerCommand::Match(FinanceBankMatch {
                        base: base?,
                        ledger_id: ledger_id?,
                    }))
                })
            }
            Self::Issue => {
                let request_id = f.uuid("requestId");
                let return_line_id = f.uuid("returnLineId");
                let quantity = f.pattern(
                    "quantity",
                    |s| {
                        (1..=6).contains(&s.len())
                            && !s.starts_with('0')
                            && s.bytes().all(|b| b.is_ascii_digit())
                    },
                    r"/^[1-9]\d{0,5}$/",
                );
                let posting_date = date(&mut f, "postingDate");
                let description = f.trimmed("description", 1, 200);
                f.finish(|| {
                    Some(LedgerCommand::Issue(FinanceIssueCredit {
                        request_id: request_id?,
                        return_line_id: return_line_id?,
                        quantity: quantity?,
                        posting_date: posting_date?,
                        description: description?,
                    }))
                })
            }
            Self::Allocate => {
                let base = FinanceJournalPost::fields(&mut f);
                let invoice_id = f.uuid("invoiceId");
                let invoice_row_version = f.positive("invoiceRowVersion", None);
                let amount = positive(&mut f, "0원보다 큰 금액을 입력하세요.");
                let posting_date = date(&mut f, "postingDate");
                f.finish(|| {
                    Some(LedgerCommand::Allocate(FinanceAllocateCredit {
                        base: base?,
                        invoice_id: invoice_id?,
                        invoice_row_version: invoice_row_version?,
                        amount: amount?,
                        posting_date: posting_date?,
                    }))
                })
            }
            Self::Refund => {
                let base = FinanceJournalPost::fields(&mut f);
                let bank_account_id = f.uuid("bankAccountId");
                let amount = positive(&mut f, "0원보다 큰 금액을 입력하세요.");
                let posting_date = date(&mut f, "postingDate");
                let description = f.trimmed("description", 1, 200);
                f.finish(|| {
                    Some(LedgerCommand::Refund(FinanceRefundCredit {
                        base: base?,
                        bank_account_id: bank_account_id?,
                        amount: amount?,
                        posting_date: posting_date?,
                        description: description?,
                    }))
                })
            }
            Self::Invoice => {
                let request_id = f.uuid("requestId");
                let receipt_id = f.uuid("receiptId");
                let account_id = f.optional_uuid("accountId");
                let reference = f.trimmed("reference", 1, 100);
                let posting_date = date(&mut f, "postingDate");
                let unit_price = amount(&mut f, "unitPrice");
                f.finish(|| {
                    Some(LedgerCommand::Invoice(FinancePurchaseInvoice {
                        request_id: request_id?,
                        receipt_id: receipt_id?,
                        account_id: account_id?,
                        reference: reference?,
                        posting_date: posting_date?,
                        unit_price: unit_price?,
                    }))
                })
            }
            Self::Settle => {
                let base = FinanceJournalPost::fields(&mut f);
                let posting_date = date(&mut f, "postingDate");
                let amount = amount(&mut f, "amount");
                let description = f.trimmed("description", 1, 200);
                f.finish(|| {
                    Some(LedgerCommand::Settle(FinanceSettle {
                        base: base?,
                        posting_date: posting_date?,
                        amount: amount?,
                        description: description?,
                    }))
                })
            }
        }
    }
}

impl LedgerCommand {
    pub fn audit(&self) -> (&str, &'static [&'static str]) {
        match self {
            Self::Register(c) => (
                &c.request_id,
                &[
                    "accountId",
                    "transactionDate",
                    "reference",
                    "direction",
                    "amount",
                ],
            ),
            Self::Match(c) => (&c.base.request_id, &["ledgerId", "matchedBy", "matchedAt"]),
            Self::Issue(c) => (
                &c.request_id,
                &["returnLineId", "invoiceId", "quantity", "ledger"],
            ),
            Self::Allocate(c) => (&c.base.request_id, &["creditId", "invoiceId", "credited"]),
            Self::Refund(c) => (&c.base.request_id, &["creditId", "refunded", "ledger"]),
            Self::Invoice(c) => (&c.request_id, &["invoice", "ledger"]),
            Self::Settle(c) => (&c.base.request_id, &["settlement", "paid", "ledger"]),
        }
    }
    pub async fn execute(&self, tx: &mut Tx, actor: Uuid) -> Result<Value, ApiProblem> {
        match self {
            Self::Register(c) => bank::register(tx, c).await,
            Self::Match(c) => bank::match_transaction(tx, actor, c).await,
            Self::Issue(c) => credits::issue(tx, c).await,
            Self::Allocate(c) => credits::allocate(tx, c).await,
            Self::Refund(c) => credits::refund(tx, c).await,
            Self::Invoice(c) => settlements::invoice(tx, c).await,
            Self::Settle(c) => settlements::settle(tx, c).await,
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use crate::dto::hash_input;
    use ax_kernel::command;
    #[test]
    fn hashes_match_ts_call_sites() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../kernel/tests/fixtures/command-vectors/finance.json"
        ))
        .unwrap();
        for (operation, count) in [
            (LedgerOp::Register, 1),
            (LedgerOp::Match, 1),
            (LedgerOp::Issue, 1),
            (LedgerOp::Allocate, 1),
            (LedgerOp::Refund, 1),
            (LedgerOp::Invoice, 2),
            (LedgerOp::Settle, 1),
        ] {
            let group = fixture["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|op| op["operation"] == operation.name())
                .unwrap();
            let cases = group["cases"].as_array().unwrap();
            assert_eq!(cases.len(), count);
            for case in cases {
                let command = operation.parse(&case["body"]).unwrap();
                let input = hash_input(&command);
                assert_eq!(input["requestId"], command.audit().0);
                assert_eq!(
                    command::stringify(&input),
                    case["serialized"],
                    "{}",
                    operation.name()
                );
                assert_eq!(
                    command::digest(&input),
                    case["sha256"],
                    "{}",
                    operation.name()
                );
            }
        }
    }
}
