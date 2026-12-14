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

fn problem(report: &Report) -> ApiProblem {
    validation_problem(report.iter().map(|(path, error)| {
        let segments = path
            .__iter()
            .rev()
            .filter_map(|(kind, component)| match kind {
                Kind::Key => Some(Value::from(component.as_str())),
                Kind::Index => component.parse::<u64>().ok().map(Value::from),
                Kind::None => None,
            })
            .collect();
        (segments, error.message().to_owned())
    }))
}

/// (경로, 메시지) 목록을 Zod `error.flatten()`의 `details`와 `issues` 형태로 바꾼다.
pub fn validation_problem(failures: impl IntoIterator<Item = (Vec<Value>, String)>) -> ApiProblem {
    let mut form_errors = Vec::new();
    let mut field_errors: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut issues = Vec::new();
    for (segments, message) in failures {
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
    problem.details = Some(Box::new(
        json!({ "formErrors": form_errors, "fieldErrors": field_errors }),
    ));
    problem.issues = Some(issues.into_boxed_slice());
    problem
}
