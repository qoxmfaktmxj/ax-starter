//! 행 버전(낙관적 잠금) 검사.

use crate::ApiProblem;

/// `row_version + 1`. integer 열 한계를 넘으면 TS도 DB 오류(500)다.
pub fn next(version: i32) -> Result<i32, ApiProblem> {
    version.checked_add(1).ok_or_else(ApiProblem::internal)
}

/// TS `approvals/service.ts:56-57` `conflict()`와 같은 409 `VERSION_CONFLICT`.
/// 모듈마다 문구가 다르면 호출 측이 `message`를 바꾼다.
pub fn conflict() -> ApiProblem {
    ApiProblem::conflict(
        "처리 상태가 바뀌었습니다. 다시 조회하세요.",
        "VERSION_CONFLICT",
    )
}

/// DB integer보다 큰 입력은 자릿수를 줄이지 않고 비교한다.
pub fn check(current: i32, expected: impl Into<i64>) -> Result<(), ApiProblem> {
    if i64::from(current) == expected.into() {
        Ok(())
    } else {
        Err(conflict())
    }
}
