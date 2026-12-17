//! 판매와 생산 계획이 공유하는 원천 문서별 미처리 수량.
use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SalesLine {
    #[schema(format = Uuid)]
    pub item_id: String,
    pub code: String,
    pub name: String,
    pub unit: String,
    pub quantity: String,
    pub unit_price: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SalesLineQty {
    pub item_id: String,
    pub quantity: String,
}

// 판매 수량은 음수가 없는 정수 문자열이다. 반품 수량은 DB에서 소수부가 0인 형태로 올 수 있다.
// 자릿수 제한 없이 차감하고, 잔량이 0 이하인 행은 제외한다.
fn remaining(quantity: &str, used: &[&str]) -> Option<String> {
    let mut digits: Vec<_> = quantity
        .chars()
        .rev()
        .map(|c| c.to_digit(10))
        .collect::<Option<_>>()?;
    for value in used {
        let whole = match value.split_once('.') {
            Some((whole, fraction))
                if !fraction.is_empty() && fraction.bytes().all(|b| b == b'0') =>
            {
                whole
            }
            _ => value,
        };
        let mut borrow = 0;
        let mut subtract = whole.chars().rev();
        for digit in &mut digits {
            let n = match subtract.next() {
                Some(c) => c.to_digit(10)?,
                None => 0,
            } + borrow;
            borrow = u32::from(*digit < n);
            *digit = *digit + 10 * borrow - n;
        }
        if borrow != 0 || subtract.any(|c| c != '0') {
            return None;
        }
    }
    let result: String = digits
        .into_iter()
        .rev()
        .skip_while(|&n| n == 0)
        .filter_map(|n| char::from_digit(n, 10))
        .collect();
    (!result.is_empty()).then_some(result)
}

pub fn remaining_sales_lines(
    source: &[SalesLine],
    children: &[Vec<SalesLineQty>],
) -> Vec<SalesLine> {
    let mut used: HashMap<&str, Vec<&str>> = HashMap::new();
    for row in children.iter().flatten() {
        used.entry(&row.item_id).or_default().push(&row.quantity);
    }
    source
        .iter()
        .filter_map(|line| {
            let quantities = used
                .get(line.item_id.as_str())
                .map(Vec::as_slice)
                .unwrap_or_default();
            Some(SalesLine {
                quantity: remaining(&line.quantity, quantities)?,
                ..line.clone()
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(id: &str, qty: &str) -> SalesLine {
        SalesLine {
            item_id: id.into(),
            code: id.into(),
            name: format!("품목 {id}"),
            unit: "개".into(),
            quantity: qty.into(),
            unit_price: "1234".into(),
        }
    }

    fn child(id: &str, qty: &str) -> SalesLineQty {
        SalesLineQty {
            item_id: id.into(),
            quantity: qty.into(),
        }
    }

    #[test]
    fn subtracts_per_item_and_keeps_source_order_and_metadata() {
        let source = [
            line("C", "10"),
            line("A", "4"),
            line("B", "6"),
            line("D", "2"),
            line("E", "9"),
        ];
        let children = vec![
            vec![child("A", "4"), child("C", "2.0"), child("D", "5")],
            vec![child("C", "3.000000"), child("B", "1"), child("X", "9")],
        ];
        let result = remaining_sales_lines(&source, &children);
        assert_eq!(result.len(), 3);
        assert_eq!(result, [line("C", "5"), line("B", "5"), line("E", "9")]);
        assert_eq!(source[0].quantity, "10");
    }

    #[test]
    fn preserves_large_integer_digits_and_independent_rows() {
        let source = [
            line("A", "10000000000000000000000000000000000000000"),
            line("A", "9007199254740993"),
        ];
        let children = vec![vec![child("A", "1.000")]];
        assert_eq!(
            remaining_sales_lines(&source, &children),
            [
                line("A", "9999999999999999999999999999999999999999"),
                line("A", "9007199254740992")
            ]
        );
        assert_eq!(remaining_sales_lines(&source, &[]), source);
    }
}
