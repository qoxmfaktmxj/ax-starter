//! 기초 손익은 이익잉여금에, 당기 손익은 당기 수익과 비용에 반영한다.
use ax_kernel::ApiProblem;
use serde::{Deserialize, Serialize, Serializer};
use utoipa::ToSchema;

use crate::won;

#[derive(Debug, Clone, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FinanceTrialRow {
    #[schema(format=Uuid)]
    pub id: String,
    pub code: String,
    pub name: String,
    #[serde(rename = "type")]
    #[schema(pattern = "^(ASSET|LIABILITY|EQUITY|INCOME|EXPENSE)$")]
    pub account_type: String,
    pub opening_debit: String,
    pub opening_credit: String,
    pub debit: String,
    pub credit: String,
    pub closing_debit: String,
    pub closing_credit: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct FinanceStatementAccount {
    #[schema(format=Uuid)]
    pub id: String,
    pub code: String,
    pub name: String,
    pub balance: String,
}

fn decimal<S: Serializer>(amount: &i128, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_str(amount)
}

#[derive(Debug, Default, Serialize, ToSchema)]
pub struct FinanceStatementGroup {
    pub accounts: Vec<FinanceStatementAccount>,
    #[serde(serialize_with = "decimal")]
    #[schema(value_type=String)]
    pub total: i128,
}

#[derive(Debug, Default, Serialize, ToSchema)]
#[serde(rename_all = "UPPERCASE")]
pub struct FinanceStatementGroups {
    pub asset: FinanceStatementGroup,
    pub liability: FinanceStatementGroup,
    pub equity: FinanceStatementGroup,
    pub income: FinanceStatementGroup,
    pub expense: FinanceStatementGroup,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FinanceStatements {
    pub groups: FinanceStatementGroups,
    pub prior_earnings: String,
    pub period_earnings: String,
    pub total_equity: String,
    pub liabilities_and_equity: String,
    pub difference: String,
}

pub fn finance_statements(trial: &[FinanceTrialRow]) -> Result<FinanceStatements, ApiProblem> {
    let mut groups = FinanceStatementGroups::default();
    let mut prior = 0;
    for row in trial {
        let (group, period, debit_normal) = match row.account_type.as_str() {
            "ASSET" => (&mut groups.asset, false, true),
            "LIABILITY" => (&mut groups.liability, false, false),
            "EQUITY" => (&mut groups.equity, false, false),
            "INCOME" => (&mut groups.income, true, false),
            "EXPENSE" => (&mut groups.expense, true, true),
            _ => return Err(ApiProblem::internal()),
        };
        let net = if period {
            prior += won(&row.opening_credit)? - won(&row.opening_debit)?;
            won(&row.debit)? - won(&row.credit)?
        } else {
            won(&row.closing_debit)? - won(&row.closing_credit)?
        };
        if net != 0 {
            let balance = if debit_normal { net } else { -net };
            group.total += balance;
            group.accounts.push(FinanceStatementAccount {
                id: row.id.clone(),
                code: row.code.clone(),
                name: row.name.clone(),
                balance: balance.to_string(),
            });
        }
    }
    let period = groups.income.total - groups.expense.total;
    let equity = groups.equity.total + prior + period;
    let combined = groups.liability.total + equity;
    Ok(FinanceStatements {
        prior_earnings: prior.to_string(),
        period_earnings: period.to_string(),
        total_equity: equity.to_string(),
        liabilities_and_equity: combined.to_string(),
        difference: (groups.asset.total - combined).to_string(),
        groups,
    })
}
