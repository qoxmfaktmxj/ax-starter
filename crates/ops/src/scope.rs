//! 프로젝트와 외주가 함께 쓰는 조직 접근 범위.
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    write,
};
use uuid::Uuid;

/// 전사 또는 소속 조직 하나.
pub(crate) struct Access {
    pub all: bool,
    pub org_id: Option<Uuid>,
}

impl Access {
    /// `session`은 요청 시점 Actor, `current`는 재조회한 현재 계정이다. 둘 다 전사이거나 같은 조직이어야 한다.
    /// `permission`이 없으면 [`write::require_grant`]의 403, 범위가 맞지 않으면 `message`로 403이다.
    pub fn of(
        session: &Actor,
        current: &Actor,
        permission: Permission,
        message: &str,
    ) -> Result<Self, ApiProblem> {
        write::require_grant(session, current, permission)?;
        let all = session.data_scope == DataScope::All && current.data_scope == DataScope::All;
        let own = session.data_scope == DataScope::Org
            && current.data_scope == DataScope::Org
            && current.org_id.is_some()
            && session.org_id == current.org_id;
        if !all && !own {
            return Err(ApiProblem::forbidden(message));
        }
        Ok(Self {
            all,
            org_id: current.org_id,
        })
    }

    /// TS `!access.all && orgId !== access.orgId`. 조직 ID는 문자열로 비교한다(대문자는 다른 조직).
    pub fn foreign(&self, org_id: &str) -> bool {
        !self.all && self.org_id.map(|id| id.to_string()).as_deref() != Some(org_id)
    }
}
