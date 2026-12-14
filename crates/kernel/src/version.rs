//! 행 버전(낙관적 잠금) 검사.

use crate::ApiProblem;

/// TS `approvals/service.ts:56-57` `conflict()`와 같은 409 `VERSION_CONFLICT`.
/// 모듈마다 문구가 다르면 호출 측이 `message`를 바꾼다.
pub fn check(current: i32, expected: i32) -> Result<(), ApiProblem> {
    if current == expected {
        Ok(())
    } else {
        Err(ApiProblem::conflict(
            "처리 상태가 바뀌었습니다. 다시 조회하세요.",
            "VERSION_CONFLICT",
        ))
    }
}
