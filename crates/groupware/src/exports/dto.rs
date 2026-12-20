//! `packages/contracts/exports.ts` exportRequest와 같은 판정과 오류.
//! 결과의 키 순서는 Zod 결과처럼 스키마 선언 순서(requestId, format, query, selectedIds)다.

use ax_kernel::{
    ApiProblem,
    validate::{Fields, expect_object, is_uuid, not_object, received},
};
use ax_org::employees::EmployeeQuery;
use serde::Serialize;
use serde_json::{Map, Value};
use utoipa::ToSchema;

const FORMATS: &[&str] = &["xlsx", "pdf"];
const ONE_OF: &str = "조회 조건 또는 선택 행 중 하나를 지정하세요";

#[derive(Debug, Clone)]
pub(super) struct ExportRequest {
    /// 본문 원문(대소문자를 바꾸지 않는다). `export_jobs.idempotency_key`에 그대로 쓴다.
    pub request_id: String,
    pub format: &'static str,
    pub query: Option<EmployeeQuery>,
    pub selected_ids: Option<Vec<String>>,
}

// OpenAPI 전용 본문 설명. 실제 판정은 `ExportRequest::parse`가 한다.
// OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ExportRequest)]
pub(super) struct ExportRequestBody {
    #[schema(format = Uuid)]
    request_id: String,
    #[schema(pattern = "^(xlsx|pdf)$")]
    format: String,
    #[schema(nullable = false)]
    query: Option<EmployeeQuery>,
    #[schema(nullable = false, min_items = 1, max_items = 100)]
    selected_ids: Option<Vec<String>>,
}

impl ExportRequest {
    /// `exportRequest.parse(body)`. 실패하면 Zod 오류와 같은 422다.
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        let request_id = f.uuid("requestId");
        let format = f.one_of("format", FORMATS);
        let query = match object.get("query") {
            None => Some(None),
            Some(Value::Object(inner)) => {
                let (query, g) = EmployeeQuery::read(inner);
                f.nest(&[Value::from("query")], g);
                query.map(Some)
            }
            other => {
                f.abort("query", not_object(other));
                None
            }
        };
        let selected_ids = if object.contains_key("selectedIds") {
            selected_ids(&mut f).map(Some)
        } else {
            Some(None)
        };
        f.strict(&["requestId", "format", "query", "selectedIds"]);
        // `.refine(Boolean(query) !== Boolean(selectedIds))`. JSON 값의 객체와 배열은 언제나 참이므로 키가
        // 있는지와 같다. 타입 오류가 있으면 Zod처럼 건너뛴다.
        if !f.aborted() && object.contains_key("query") == object.contains_key("selectedIds") {
            f.fail_path(Vec::new(), ONE_OF);
        }
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                format: format?,
                query: query?,
                selected_ids: selected_ids?,
            })
        })
    }

    /// service.ts requestExport의 해시 입력 `{ format, query, selectedIds }`. 없는 키는 JSON.stringify처럼 뺀다.
    pub fn hash_input(&self) -> Value {
        let mut out = Map::new();
        out.insert("format".to_owned(), Value::from(self.format));
        self.insert_target(&mut out);
        Value::Object(out)
    }

    /// `export_jobs.request`에 저장하는 Zod 결과.
    pub fn stored(&self) -> Value {
        let mut out = Map::new();
        out.insert("requestId".to_owned(), Value::from(self.request_id.clone()));
        out.insert("format".to_owned(), Value::from(self.format));
        self.insert_target(&mut out);
        Value::Object(out)
    }

    fn insert_target(&self, out: &mut Map<String, Value>) {
        if let Some(query) = &self.query {
            let value = serde_json::to_value(query).unwrap_or(Value::Null);
            out.insert("query".to_owned(), value);
        }
        if let Some(ids) = &self.selected_ids {
            out.insert("selectedIds".to_owned(), Value::from(ids.clone()));
        }
    }
}

/// `z.array(z.uuid()).min(1).max(100)`. 상한을 넘으면 원소를 읽지 않는다.
fn selected_ids(f: &mut Fields<'_>) -> Option<Vec<String>> {
    let items = f.array("selectedIds", 1, 100)?;
    let mut out = Some(Vec::with_capacity(items.len()));
    for (index, item) in items.iter().enumerate() {
        let path = vec![Value::from("selectedIds"), Value::from(index)];
        match item {
            Value::String(id) if is_uuid(id) => {
                if let Some(list) = out.as_mut() {
                    list.push(id.clone());
                }
            }
            Value::String(_) => {
                f.fail_path(path, "Invalid UUID");
                out = None;
            }
            other => {
                let message = format!(
                    "Invalid input: expected string, received {}",
                    received(Some(other))
                );
                f.abort_path(path, message);
                out = None;
            }
        }
    }
    out
}
