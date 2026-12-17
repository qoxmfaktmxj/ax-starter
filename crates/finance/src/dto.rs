//! TS contracts/finance.ts와 같은 입력 변환, 생략 필드 및 멱등 해시 순서.
use ax_kernel::{
    ApiProblem,
    http::{search_param, search_params},
    validate::{
        Fields, expect_object, is_iso_date, js_number, js_trim, not_object, received,
        validation_problem,
    },
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use utoipa::ToSchema;

use crate::journal::FinanceLine;

pub(crate) const ACCOUNT_TYPES: &[&str] = &["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"];

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceAccountSave {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(pattern = "^[0-9]{3,12}$")]
    pub code: String,
    #[schema(min_length = 1, max_length = 100)]
    pub name: String,
    #[serde(rename = "type")]
    #[schema(pattern = "^(ASSET|LIABILITY|EQUITY|INCOME|EXPENSE)$")]
    pub account_type: String,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub is_bank: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable=false,format=Uuid)]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, minimum = 1)]
    pub row_version: Option<i64>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceJournalSave {
    #[schema(format=Uuid)]
    pub request_id: String,
    #[schema(format=Date)]
    pub posting_date: String,
    #[schema(min_length = 1, max_length = 200)]
    pub description: String,
    #[schema(min_items = 2, max_items = 100)]
    pub lines: Vec<FinanceLine>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable=false,format=Uuid)]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, minimum = 1)]
    pub row_version: Option<i64>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceJournalPost {
    #[schema(format=Uuid)]
    pub id: String,
    #[schema(minimum = 1)]
    pub row_version: i64,
    #[schema(format=Uuid)]
    pub request_id: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceReviewPeriod {
    #[schema(pattern = "^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$")]
    pub month: String,
    #[schema(format=Uuid)]
    pub request_id: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceClosePeriod {
    #[serde(flatten)]
    pub review: FinanceReviewPeriod,
    #[schema(minimum = 1)]
    pub row_version: i64,
}

#[derive(Debug)]
pub(crate) struct ReportFilter {
    pub from: String,
    pub to: String,
    pub account_id: Option<String>,
    pub page: i64,
}

pub(crate) fn date(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let s = f.string(key)?;
    if !is_iso_date(s) {
        f.fail(key, "Invalid ISO date");
    }
    if s.starts_with("0000-") {
        f.fail(key, "유효한 연도를 입력하세요.");
    }
    Some(s.to_owned())
}

pub(crate) fn page(f: &mut Fields<'_>, value: Option<&str>) -> Option<i64> {
    match value {
        None => Some(1),
        Some(s) => f.checked_int("page", js_number(s), 1., Some(10000.)),
    }
}

pub(crate) fn page_number(query: Option<&str>) -> Result<i64, ApiProblem> {
    let value = search_param(query, "page");
    let obj = Map::new();
    let mut f = Fields::new(&obj);
    let n = page(&mut f, value.as_deref());
    // pageNumber.parse(rawPage)는 객체 필드가 아니라 루트에 오류를 기록한다.
    f.finish(|| n).map_err(|err| {
        validation_problem(
            err.issues
                .into_iter()
                .flat_map(|items| items.into_vec())
                .map(|issue| {
                    (
                        vec![],
                        issue["message"].as_str().unwrap_or_default().to_owned(),
                    )
                }),
        )
    })
}

pub(crate) fn check_range(f: &mut Fields<'_>, from: &Option<String>, to: &Option<String>) {
    // Zod는 ISO 날짜 형식이 틀려도 두 문자열을 JS UTF-16 순서로 비교한다.
    if !f.aborted()
        && let (Some(start), Some(end)) = (from, to)
        && start.encode_utf16().cmp(end.encode_utf16()).is_gt()
    {
        f.fail_path(vec![], "조회 시작일은 종료일보다 늦을 수 없습니다.");
    }
}

impl ReportFilter {
    pub fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let obj = search_params(query);
        let mut f = Fields::new(&obj);
        let from = date(&mut f, "from");
        let to = date(&mut f, "to");
        let account_id = f.optional_uuid("accountId");
        let page = page(&mut f, obj.get("page").and_then(Value::as_str));
        check_range(&mut f, &from, &to);
        f.finish(|| {
            Some(Self {
                from: from?,
                to: to?,
                account_id: account_id?,
                page: page?,
            })
        })
    }
}

const INVALID_MONTH: &str = "회계기간을 YYYY-MM 형식으로 선택하세요.";

fn valid_month(s: &str) -> bool {
    s.len() == 7
        && !s.starts_with("0000")
        && s.as_bytes()[..4].iter().all(u8::is_ascii_digit)
        && matches!(
            &s.as_bytes()[4..],
            [b'-', b'0', b'1'..=b'9'] | [b'-', b'1', b'0'..=b'2']
        )
}

pub(crate) fn month_query(query: Option<&str>) -> Result<String, ApiProblem> {
    match search_param(query, "month") {
        Some(s) if valid_month(&s) => Ok(s),
        Some(_) => Err(validation_problem([(vec![], INVALID_MONTH.to_owned())])),
        None => Err(validation_problem([(
            vec![],
            "Invalid input: expected string, received null".to_owned(),
        )])),
    }
}

fn boolean(f: &mut Fields<'_>, obj: &Map<String, Value>, key: &str) -> Option<bool> {
    if let Some(Value::Bool(value)) = obj.get(key) {
        Some(*value)
    } else {
        f.abort(
            key,
            format!(
                "Invalid input: expected boolean, received {}",
                received(obj.get(key))
            ),
        );
        None
    }
}

// 두 저장 명령은 본문과 revision union을 각각 검사하는 Zod intersection이다.
fn save_object(body: &Value) -> Result<&Map<String, Value>, ApiProblem> {
    body.as_object().ok_or_else(|| {
        validation_problem([
            (vec![], not_object(Some(body))),
            (vec![], "Invalid input".to_owned()),
        ])
    })
}

fn revision(f: &mut Fields<'_>, obj: &Map<String, Value>) -> (Option<String>, Option<i64>) {
    match (obj.get("id"), obj.get("rowVersion")) {
        (None, None) => (None, None),
        (Some(Value::String(_)), Some(n)) if n.as_f64().is_some_and(|n| n.fract() == 0.) => {
            (f.uuid("id"), f.positive("rowVersion", None))
        }
        _ => {
            f.abort_path(vec![], "Invalid input");
            (None, None)
        }
    }
}

impl FinanceAccountSave {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = save_object(body)?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId");
        let code = f.string("code").map(js_trim);
        if code
            .is_some_and(|s| !(3..=12).contains(&s.len()) || !s.bytes().all(|b| b.is_ascii_digit()))
        {
            f.fail("code", "계정코드는 숫자 3~12자리로 입력하세요.");
        }
        let name = f.trimmed("name", 1, 100);
        let account_type = f.one_of("type", ACCOUNT_TYPES);
        let active = boolean(&mut f, obj, "active");
        let is_bank = if obj.contains_key("isBank") {
            boolean(&mut f, obj, "isBank")
        } else {
            None
        };
        let (id, row_version) = revision(&mut f, obj);
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                code: code?.to_owned(),
                name: name?,
                account_type: account_type?.to_owned(),
                active: active?,
                is_bank,
                id,
                row_version,
            })
        })
    }
}

pub(crate) fn amount(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let s = f.string(key)?;
    if !(1..=16).contains(&s.len())
        || (s.len() > 1 && s.starts_with('0'))
        || !s.bytes().all(|b| b.is_ascii_digit())
    {
        f.fail(key, "금액은 16자리 이하의 원 단위 정수로 입력하세요.");
    }
    Some(s.to_owned())
}

impl FinanceJournalSave {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = save_object(body)?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId");
        let posting_date = date(&mut f, "postingDate");
        let description = f.trimmed("description", 1, 200);
        let mut lines = Vec::new();
        if let Some(items) = f.array("lines", 2, 100) {
            for (i, item) in items.iter().enumerate() {
                let prefix = [Value::from("lines"), Value::from(i)];
                let Some(row) = item.as_object() else {
                    f.abort_path(prefix.to_vec(), not_object(Some(item)));
                    continue;
                };
                let mut g = Fields::new(row);
                let id = g.uuid("accountId");
                let debit = amount(&mut g, "debit");
                let credit = amount(&mut g, "credit");
                if let (Some(account_id), Some(debit), Some(credit)) = (id, debit, credit) {
                    lines.push(FinanceLine {
                        account_id,
                        debit,
                        credit,
                    });
                }
                f.nest(&prefix, g);
            }
        }
        let (id, row_version) = revision(&mut f, obj);
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                posting_date: posting_date?,
                description: description?,
                lines,
                id,
                row_version,
            })
        })
    }
}

impl FinanceJournalPost {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let mut f = Fields::new(expect_object(body)?);
        let base = Self::fields(&mut f);
        f.finish(|| base)
    }

    pub(crate) fn fields(f: &mut Fields<'_>) -> Option<Self> {
        let id = f.uuid("id");
        let row_version = f.positive("rowVersion", None);
        let request_id = f.uuid("requestId");
        Some(Self {
            id: id?,
            row_version: row_version?,
            request_id: request_id?,
        })
    }
}

impl FinanceReviewPeriod {
    fn fields(f: &mut Fields<'_>) -> Option<Self> {
        let month = f.string("month");
        if month.is_some_and(|s| !valid_month(s)) {
            f.fail("month", INVALID_MONTH);
        }
        let request_id = f.uuid("requestId");
        Some(Self {
            month: month?.to_owned(),
            request_id: request_id?,
        })
    }

    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let mut f = Fields::new(expect_object(body)?);
        let review = Self::fields(&mut f);
        f.finish(|| review)
    }
}

impl FinanceClosePeriod {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let mut f = Fields::new(expect_object(body)?);
        let review = FinanceReviewPeriod::fields(&mut f);
        let row_version = f.positive("rowVersion", None);
        f.finish(|| {
            Some(Self {
                review: review?,
                row_version: row_version?,
            })
        })
    }
}

pub(crate) fn hash_input(input: &impl Serialize) -> Value {
    json!(input)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn workspace_and_reports_use_distinct_query_semantics() {
        assert_eq!(page_number(Some("page=0x10&page=bad")).unwrap(), 16);
        let error = page_number(Some("page=0")).unwrap_err();
        assert_eq!(error.issues.unwrap()[0]["path"], json!([]));
        let report =
            ReportFilter::parse(Some("from=2026-01-01&to=2026-01-31&page=bad&page=3")).unwrap();
        assert_eq!(report.page, 3);
        assert_eq!(
            month_query(Some("month=2026-02&month=bad")).unwrap(),
            "2026-02"
        );
        assert!(month_query(Some("month=0000-01")).is_err());
    }

    #[test]
    fn invalid_report_dates_follow_js_utf16_order() {
        // U+10000의 첫 UTF-16 단위는 U+E000보다 작다.
        let error = ReportFilter::parse(Some("from=%F0%90%80%80&to=%EE%80%80")).unwrap_err();
        assert_eq!(
            error.issues.unwrap().as_ref(),
            &[
                json!({"path":["from"],"message":"Invalid ISO date"}),
                json!({"path":["to"],"message":"Invalid ISO date"}),
            ]
        );
    }

    #[test]
    fn reversed_invalid_report_dates_also_report_range_error() {
        let error = ReportFilter::parse(Some("from=%EE%80%80&to=%F0%90%80%80")).unwrap_err();
        assert_eq!(
            error.issues.unwrap().as_ref(),
            &[
                json!({"path":["from"],"message":"Invalid ISO date"}),
                json!({"path":["to"],"message":"Invalid ISO date"}),
                json!({"path":[],"message":"조회 시작일은 종료일보다 늦을 수 없습니다."}),
            ]
        );
    }

    #[test]
    fn account_revision_union_preserves_root_and_field_errors() {
        let mut body = json!({
            "requestId":"a0000000-0000-4000-8000-000000000065","code":" 1000 ","name":"현금",
            "type":"ASSET","active":true,"id":"invalid","rowVersion":0
        });
        let issues = FinanceAccountSave::parse(&body)
            .unwrap_err()
            .issues
            .unwrap();
        assert_eq!(issues[0]["path"], json!(["id"]));
        assert_eq!(issues[1]["path"], json!(["rowVersion"]));
        body["rowVersion"] = Value::Null;
        let issues = FinanceAccountSave::parse(&body)
            .unwrap_err()
            .issues
            .unwrap();
        assert_eq!(
            issues.as_ref(),
            &[json!({"path":[],"message":"Invalid input"})]
        );
    }
}
