//! 사원명부 출력물(`packages/server/reports/render.ts`).
//! 행은 `export_job_items.projected_json`(필드 권한을 적용한 EmployeeRow JSON)이다.
pub mod pdf;
pub mod xlsx;

/// 필드 권한에 따라 넣는 선택 열.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Columns {
    pub email: bool,
    pub salary: bool,
}

/// 렌더링 실패. 재시도 판정은 Worker가 한다.
#[derive(Debug)]
pub enum RenderError {
    /// Chromium 비정상 종료나 저장소 같은 일시 오류. 재시도 대상이다.
    Transient(anyhow::Error),
    /// 제한 시간 초과. 재시도 대상이다.
    Timeout,
    /// 입력이나 출력물이 잘못됨. 재시도하지 않는다.
    Invalid(anyhow::Error),
}

impl std::fmt::Display for RenderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Transient(e) => write!(f, "transient render error: {e}"),
            Self::Timeout => f.write_str("render timeout"),
            Self::Invalid(e) => write!(f, "invalid render input: {e}"),
        }
    }
}

impl std::error::Error for RenderError {}
