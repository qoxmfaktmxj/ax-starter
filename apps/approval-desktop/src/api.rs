use serde::{Deserialize, Serialize};
use std::{net::ToSocketAddrs, time::Duration};

pub const ORIGIN: &str = "http://localhost:3188";
const COOKIE: &str = "better-auth.session_token";

#[derive(Clone, Serialize, Deserialize)]
pub struct Session {
    pub username: String,
    #[serde(default)]
    pub cookie: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearer: Option<String>,
}

#[derive(Clone)]
pub struct Api(ureq::Agent, String);
pub fn local_origin() -> String {
    if std::env::var("AX_APPROVALS_PROFILE").as_deref() == Ok("benchmark") {
        if let Some(port) = std::env::var("AX_WORKSPACE_TEST_PORT")
            .ok()
            .and_then(|p| p.parse::<u16>().ok())
            .filter(|p| *p > 0)
        {
            return format!("http://localhost:{port}");
        }
    }
    ORIGIN.to_owned()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchIssues {
    pub row_errors: Vec<RowIssue>,
    pub conflicts: Vec<RowConflict>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowIssue {
    pub row_key: String,
    pub field: Option<String>,
    pub message: String,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowConflict {
    pub row_id: String,
    pub current_version: i64,
}
#[derive(Debug)]
pub enum Failure {
    InvalidCredentials,
    Expired,
    Denied,
    Http(u16, String),
    Batch(u16, BatchIssues),
    Other(String),
}

impl Failure {
    pub fn batch_issues(&self) -> Option<&BatchIssues> {
        if let Self::Batch(_, issues) = self {
            Some(issues)
        } else {
            None
        }
    }
    pub fn status(&self) -> Option<u16> {
        match self {
            Self::InvalidCredentials | Self::Expired => Some(401),
            Self::Denied => Some(403),
            Self::Http(n, _) | Self::Batch(n, _) => Some(*n),
            Self::Other(_) => None,
        }
    }
    pub fn message(&self) -> String {
        match self {
            Self::InvalidCredentials => "아이디 또는 비밀번호를 확인하세요.".into(),
            Self::Expired => "세션이 만료되었습니다.".into(),
            Self::Denied => "조회 또는 실행 권한이 없습니다.".into(),
            Self::Batch(_, issues) => issues
                .row_errors
                .iter()
                .map(|r| r.message.clone())
                .chain(
                    issues
                        .conflicts
                        .iter()
                        .map(|r| format!("현재 버전 {}. 최신 행을 확인하세요.", r.current_version)),
                )
                .collect::<Vec<_>>()
                .join(
                    "
",
                ),
            Self::Other(m) | Self::Http(_, m) => m.clone(),
        }
    }
}
impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message())
    }
}
impl From<ureq::Error> for Failure {
    fn from(e: ureq::Error) -> Self {
        match e {
            ureq::Error::Status(401, _) => Self::Expired,
            ureq::Error::Status(403, _) => Self::Denied,
            ureq::Error::Status(code, res) => {
                let fallback = match code {
                    404 => "문서를 찾을 수 없습니다.".into(),
                    _ => format!("서버 응답 {code}. 다시 시도하세요."),
                };
                let payload = res.into_json::<serde_json::Value>().unwrap_or_default();
                if let Ok(issues) = serde_json::from_value::<BatchIssues>(payload.clone()) {
                    if !(issues.row_errors.is_empty() && issues.conflicts.is_empty()) {
                        return Self::Batch(code, issues);
                    }
                }
                let message = payload
                    .get("message")
                    .and_then(|s| s.as_str())
                    .map(str::to_owned)
                    .unwrap_or(fallback);
                Self::Http(code, message)
            }
            _ => Self::Other("그룹웨어에 연결할 수 없습니다. 로컬 서버를 확인하세요.".into()),
        }
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    pub receipt: String,
    pub title: String,
    pub applicant: String,
    pub organization: String,
    pub status: String,
    pub current_step: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub rows: Vec<Row>,
    pub has_next: bool,
}
#[derive(Deserialize)]
pub struct Detail {
    #[serde(flatten)]
    pub row: Row,
    pub steps: Vec<Step>,
    pub education: Option<Education>,
    pub purchase: Option<Purchase>,
}
#[derive(Deserialize)]
pub struct Step {
    pub label: String,
    pub name: String,
    pub status: String,
    pub reason: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Education {
    pub course_code: String,
    pub course_name: String,
    pub reason: String,
}
#[derive(Deserialize)]
pub struct Purchase {
    pub lines: Vec<Line>,
    pub orders: Vec<Order>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Order {
    pub number: String,
    pub supplier: String,
    pub lines: Vec<OrderLine>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrderLine {
    pub source_line_id: String,
    pub quantity: i64,
    pub received: i64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    pub source_line_id: String,
    pub code: String,
    pub name: String,
    pub quantity: i64,
    pub unit: String,
}
fn read<T: serde::de::DeserializeOwned>(response: ureq::Response) -> Result<T, Failure> {
    response
        .into_json()
        .map_err(|_| Failure::Other("서버의 결재 응답을 읽을 수 없습니다.".into()))
}

impl Api {
    pub fn new() -> Self {
        Self(
            ureq::AgentBuilder::new()
                // 로컬 Compose가 127.0.0.1에 바인딩한다. IPv6 전용 환경도 후순위로 유지한다.
                .resolver(|host: &str| {
                    let mut addresses: Vec<_> = host
                        .to_socket_addrs()?
                        .filter(|a| a.ip().is_loopback())
                        .collect();
                    addresses.sort_by_key(|a| a.is_ipv6());
                    Ok(addresses)
                })
                .redirects(0)
                .timeout(Duration::from_secs(10))
                .build(),
            local_origin(),
        )
    }
    pub fn transport(&self) -> &ureq::Agent {
        &self.0
    }
    pub fn authenticated(
        &self,
        session: &Session,
        method: &str,
        path: &str,
    ) -> Result<ureq::Request, Failure> {
        if !path.starts_with("/api/") || path.contains(['\r', '\n', '#', '\\']) {
            return Err(Failure::Other("잘못된 API 경로입니다.".into()));
        }
        let req = self
            .0
            .request(method, &format!("{}{path}", self.1))
            .set("Origin", &self.1);
        Ok(match &session.bearer {
            Some(token) => req.set("Authorization", &format!("Bearer {token}")),
            None => req.set("Cookie", &session.cookie),
        })
    }
    pub fn login(&self, user: &str, password: &str) -> Result<Session, Failure> {
        let res = self
            .0
            .post(&format!("{}/api/auth/sign-in/username", self.1))
            .set("Origin", &self.1)
            .send_json(serde_json::json!({"username":user,"password":password}))
            .map_err(|e| match Failure::from(e) {
                Failure::Expired => Failure::InvalidCredentials,
                other => other,
            })?;
        let cookie = res
            .all("Set-Cookie")
            .into_iter()
            .filter_map(|s| s.split(';').next())
            .find(|v| {
                v.split_once('=')
                    .is_some_and(|(name, value)| name == COOKIE && !value.is_empty())
            })
            .ok_or_else(|| Failure::Other("세션을 열지 못했습니다.".into()))?
            .to_owned();
        Ok(Session {
            username: user.into(),
            cookie,
            bearer: None,
        })
    }
    pub fn logout(&self, s: &Session) -> Result<(), Failure> {
        self.authenticated(s, "POST", "/api/auth/sign-out")?
            .send_json(serde_json::json!({}))?;
        Ok(())
    }
    pub fn list(&self, s: &Session, page: u32) -> Result<Page, Failure> {
        read(
            self.0
                .get(&format!("{}/api/approvals?box=pending&page={page}", self.1))
                .set("Cookie", &s.cookie)
                .call()?,
        )
    }
    pub fn detail(&self, s: &Session, id: &str) -> Result<Detail, Failure> {
        if id.len() != 36 || !id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
            return Err(Failure::Other("잘못된 문서 번호입니다.".into()));
        }
        read(
            self.0
                .get(&format!("{}/api/approvals/{id}", self.1))
                .set("Cookie", &s.cookie)
                .call()?,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn document_ids_cannot_change_the_api_path() {
        let api = Api::new();
        let session = Session {
            username: "test".into(),
            cookie: String::new(),
            bearer: None,
        };
        assert!(matches!(
            api.detail(&session, "../other"),
            Err(Failure::Other(_))
        ));
    }

    #[test]
    fn purchase_document_keeps_the_order_and_received_quantities() {
        let purchase:Purchase=serde_json::from_value(serde_json::json!({
            "lines":[{"sourceLineId":"L1","code":"IT-001","name":"노트북","quantity":3,"unit":"대"}],
            "orders":[{"number":"PO-1","supplier":"가상 공급사","lines":[{"sourceLineId":"L1","quantity":2,"received":1}]}]
        })).unwrap();
        assert_eq!(
            purchase.lines[0].source_line_id,
            purchase.orders[0].lines[0].source_line_id
        );
        assert_eq!(purchase.orders[0].lines[0].received, 1);
    }

    #[test]
    #[ignore = "requires the local demo and an existing pending test request"]
    fn fixture_login_list_detail_and_authorization() {
        let password = std::env::var("LOCAL_FIXTURE_PASSWORD").unwrap();
        let api = Api::new();
        let s = api.login("org-manager", &password).unwrap();
        let rows = api.list(&s, 1).unwrap().rows;
        let selected = &rows[0];
        let detail = api.detail(&s, &selected.id).unwrap();
        assert_eq!(detail.row.receipt, selected.receipt);
        assert!(!detail.steps.is_empty());
        assert!(detail.education.is_some() || detail.purchase.is_some());
        api.logout(&s).unwrap();
        assert!(matches!(api.list(&s, 1), Err(Failure::Expired)));
        let outsider = api.login("purchase-buyer", &password).unwrap();
        assert!(matches!(api.list(&outsider, 1), Err(Failure::Denied)));
        match api.detail(&outsider, &selected.id) {
            Err(Failure::Denied) => {}
            Err(Failure::Http(404, _)) => {}
            _ => panic!("Expected a denied or concealed document"),
        }
        api.logout(&outsider).unwrap();
    }
}
