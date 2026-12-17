//! 공급사 견적 비교와 원입고 기준 반품 금액. TS packages/core/purchasing-rfq.ts.
use ax_kernel::validate::js_trim;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RfqLine {
    #[schema(format = Uuid)]
    pub source_line_id: String,
    pub quantity: i32,
}
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RfqQuoteLine {
    #[schema(format = Uuid)]
    pub source_line_id: String,
    #[schema(pattern = "^[1-9][0-9]{0,11}$")]
    pub unit_price: String,
    #[schema(minimum = 0, maximum = 365)]
    pub lead_time_days: i32,
}
pub struct Quote<'a> {
    pub id: &'a str,
    pub valid_until: &'a str,
    pub lines: &'a [RfqQuoteLine],
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComparedQuote {
    pub id: String,
    pub total: String,
    pub expired: bool,
    pub lowest: bool,
    pub lead_time_days: i32,
    pub amounts: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComparedLine {
    pub source_line_id: String,
    pub lowest_quote_ids: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuoteComparison {
    pub lowest_total: Option<String>,
    pub quotes: Vec<ComparedQuote>,
    pub lines: Vec<ComparedLine>,
}

// 공급사 입력 순서와 무관하게 요청 행 순서로 금액을 배치한다.
pub fn compare_quotes(
    lines: &[RfqLine],
    quotes: &[Quote<'_>],
    today: &str,
) -> Result<QuoteComparison, &'static str> {
    const MISMATCH: &str = "견적 행이 요청 행과 일치하지 않습니다.";
    let mut lowest_total: Option<i128> = None;
    let mut lowest_prices = vec![None::<i128>; lines.len()];
    let mut choices = lines
        .iter()
        .map(|l| ComparedLine {
            source_line_id: l.source_line_id.clone(),
            lowest_quote_ids: vec![],
        })
        .collect::<Vec<_>>();
    let mut compared = Vec::with_capacity(quotes.len());
    for quote in quotes {
        let by_line = quote
            .lines
            .iter()
            .map(|r| (r.source_line_id.as_str(), r))
            .collect::<HashMap<_, _>>();
        if by_line.len() != quote.lines.len() || quote.lines.len() != lines.len() {
            return Err(MISMATCH);
        }
        let expired = quote.valid_until < today;
        let mut amounts = Vec::with_capacity(lines.len());
        let mut total = 0_i128;
        let mut lead_time_days = 0;
        for (index, line) in lines.iter().enumerate() {
            let row = by_line.get(line.source_line_id.as_str()).ok_or(MISMATCH)?;
            let price = row.unit_price.parse::<i128>().map_err(|_| MISMATCH)?;
            let amount = price * i128::from(line.quantity);
            total += amount;
            lead_time_days = lead_time_days.max(row.lead_time_days);
            amounts.push(amount.to_string());
            if !expired && lowest_prices[index].is_none_or(|p| price <= p) {
                let ids = &mut choices[index].lowest_quote_ids;
                if lowest_prices[index] != Some(price) {
                    ids.clear()
                }
                ids.push(quote.id.to_owned());
                lowest_prices[index] = Some(price);
            }
        }
        if !expired {
            lowest_total = Some(lowest_total.map_or(total, |old| old.min(total)))
        }
        compared.push(ComparedQuote {
            id: quote.id.to_owned(),
            total: total.to_string(),
            expired,
            lowest: false,
            lead_time_days,
            amounts,
        });
    }
    let lowest_total = lowest_total.map(|n| n.to_string());
    for row in &mut compared {
        row.lowest = !row.expired && lowest_total.as_ref() == Some(&row.total)
    }
    Ok(QuoteComparison {
        lowest_total,
        quotes: compared,
        lines: choices,
    })
}

#[derive(Debug, PartialEq, Eq)]
pub enum SelectionError {
    NotFound,
    Expired,
    ReasonRequired,
}

pub fn quote_selection(
    comparison: &QuoteComparison,
    quote_id: &str,
    reason: Option<&str>,
) -> Result<(), SelectionError> {
    let quote = comparison
        .quotes
        .iter()
        .find(|q| q.id == quote_id)
        .ok_or(SelectionError::NotFound)?;
    if quote.expired {
        return Err(SelectionError::Expired);
    }
    if !quote.lowest && reason.is_none_or(|s| js_trim(s).is_empty()) {
        return Err(SelectionError::ReasonRequired);
    }
    Ok(())
}

// 입고 평가액은 최대 24자리다. 누계액을 원 단위 반올림한 뒤 차감한다.
pub fn receipt_return_cost(valued: i128, received: i32, before: i32, quantity: i32) -> i128 {
    let total = i128::from(received);
    let share = |n: i128| (2 * valued * n + total) / (2 * total);
    share(i128::from(before) + i128::from(quantity)) - share(i128::from(before))
}

#[derive(Debug, PartialEq, Eq)]
pub struct StockPosting {
    pub clearing: i128,
    pub inventory: i128,
    pub variance: i128,
}
#[derive(Debug, PartialEq, Eq)]
pub struct DebitNote {
    pub payable: i128,
    pub clearing: i128,
    pub variance: i128,
    pub applied: i128,
}
#[derive(Debug, PartialEq, Eq)]
pub struct ReturnPostings {
    pub stock: StockPosting,
    pub debit_note: Option<DebitNote>,
}

pub fn purchase_return_postings(
    quantity: i32,
    receipt_cost: i128,
    inventory_relief: i128,
    invoice_unit_price: Option<i128>,
    invoice_open: Option<i128>,
) -> ReturnPostings {
    let stock = StockPosting {
        clearing: receipt_cost,
        inventory: inventory_relief,
        variance: receipt_cost - inventory_relief,
    };
    let debit_note = invoice_unit_price
        .zip(invoice_open)
        .map(|(unit_price, open)| {
            let payable = unit_price * i128::from(quantity);
            DebitNote {
                payable,
                clearing: receipt_cost,
                variance: payable - receipt_cost,
                applied: payable.min(open),
            }
        });
    ReturnPostings { stock, debit_note }
}
