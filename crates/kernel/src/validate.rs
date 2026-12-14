use std::collections::BTreeMap;

use axum::extract::{FromRequest, Request};
use garde::{Report, Validate, error::Kind};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::{ApiProblem, http::JsonBody};

/// garde로 검증한 JSON 본문. 실패는 TS Zod 오류와 같은 422 `details`/`issues`로 바꾼다.
pub struct Valid<T>(pub T);

impl<T, S> FromRequest<S> for Valid<T>
where
    T: DeserializeOwned + Validate,
    T::Context: Default,
    S: Send + Sync,
{
    type Rejection = ApiProblem;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        let JsonBody(value) = JsonBody::<T>::from_request(request, state).await?;
        value.validate().map_err(|report| problem(&report))?;
        Ok(Self(value))
    }
}

/// Zod `error.flatten()`와 `issues`의 형태로 바꾼다.
fn problem(report: &Report) -> ApiProblem {
    let mut form_errors = Vec::new();
    let mut field_errors: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut issues = Vec::new();
    for (path, error) in report.iter() {
        let segments: Vec<Value> = path
            .__iter()
            .rev()
            .filter_map(|(kind, component)| match kind {
                Kind::Key => Some(Value::from(component.as_str())),
                Kind::Index => component.parse::<u64>().ok().map(Value::from),
                Kind::None => None,
            })
            .collect();
        let message = error.message().to_owned();
        match segments.first() {
            None => form_errors.push(message.clone()),
            Some(first) => field_errors
                .entry(
                    first
                        .as_str()
                        .map_or_else(|| first.to_string(), str::to_owned),
                )
                .or_default()
                .push(message.clone()),
        }
        issues.push(json!({ "path": segments, "message": message }));
    }
    let mut problem = ApiProblem::invalid("입력값을 확인하세요");
    problem.details = Some(json!({ "formErrors": form_errors, "fieldErrors": field_errors }));
    problem.issues = Some(issues.into_boxed_slice());
    problem
}
