use crate::api::{Api, Failure, Session, local_origin};
use serde::Deserialize;
use std::{
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;

const CLIENT: &str = "isu-workspace";
#[derive(Deserialize)]
struct Challenge {
    device_code: String,
    user_code: String,
    verification_uri: String,
    expires_in: u64,
    interval: u64,
}
pub struct Grant {
    challenge: Challenge,
    end: Instant,
    api: Api,
}
#[derive(Deserialize)]
struct Token {
    access_token: String,
    token_type: String,
}
#[derive(Deserialize)]
struct Identity {
    user: IdentityName,
}
#[derive(Deserialize)]
struct IdentityName {
    name: String,
}
impl Grant {
    pub fn start(api: Api) -> Result<Self, Failure> {
        let base = local_origin();
        let result = api
            .transport()
            .post(&format!("{base}/api/auth/device/code"))
            .set("Origin", &base)
            .send_json(serde_json::json!({"client_id":CLIENT}))?;
        let challenge: Challenge = result
            .into_json()
            .map_err(|_| Failure::Other("기기 코드를 읽지 못했습니다.".into()))?;
        if challenge.verification_uri != format!("{base}/desktop-link")
            || challenge.device_code.is_empty()
            || challenge.user_code.is_empty()
            || challenge.user_code.len() > 32
            || !(1..=900).contains(&challenge.expires_in)
        {
            return Err(Failure::Other("기기 연결 응답이 올바르지 않습니다.".into()));
        }
        Ok(Self {
            end: Instant::now() + Duration::from_secs(challenge.expires_in),
            challenge,
            api,
        })
    }
    pub fn code(&self) -> &str {
        &self.challenge.user_code
    }
    pub fn open_browser(&self) -> Result<(), Failure> {
        let open: Vec<u16> = "open".encode_utf16().chain([0]).collect();
        let uri: Vec<u16> = self
            .challenge
            .verification_uri
            .encode_utf16()
            .chain([0])
            .collect();
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                open.as_ptr(),
                uri.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1,
            )
        };
        if result as isize <= 32 {
            return Err(Failure::Other("기본 브라우저를 열지 못했습니다.".into()));
        }
        Ok(())
    }
    pub fn wait(&self, cancel: &AtomicBool) -> Result<Option<Session>, Failure> {
        let base = local_origin();
        let mut interval = Duration::from_secs(self.challenge.interval.clamp(1, 60));
        loop {
            let next = Instant::now() + interval;
            while Instant::now() < next {
                if cancel.load(Ordering::Acquire) {
                    return Ok(None);
                }
                if Instant::now() >= self.end {
                    return Err(Failure::Other("기기 코드가 만료되었습니다.".into()));
                }
                thread::sleep(Duration::from_millis(150));
            }
            let result = self
                .api
                .transport()
                .post(&format!("{base}/api/auth/device/token"))
                .set("Origin", &base)
                .send_json(serde_json::json!({
                    "client_id": CLIENT,
                    "device_code": self.challenge.device_code,
                    "grant_type": "urn:ietf:params:oauth:grant-type:device_code"
                }));
            match result {
                Ok(response) => {
                    let data: Token = response
                        .into_json()
                        .map_err(|_| Failure::Other("기기 세션 응답을 읽지 못했습니다.".into()))?;
                    if !data.token_type.eq_ignore_ascii_case("bearer")
                        || data.access_token.is_empty()
                    {
                        return Err(Failure::Other("기기 인증 형식이 올바르지 않습니다.".into()));
                    }
                    let mut session = Session {
                        username: String::new(),
                        cookie: String::new(),
                        bearer: Some(data.access_token),
                    };
                    let identity = self
                        .api
                        .authenticated(&session, "GET", "/api/auth/get-session")?
                        .call()
                        .map_err(Failure::from)
                        .and_then(|r| {
                            r.into_json::<Identity>().map_err(|_| {
                                Failure::Other("SSO 계정을 확인할 수 없습니다.".into())
                            })
                        });
                    match identity {
                        Ok(user) if !cancel.load(Ordering::Acquire) => {
                            session.username = user.user.name;
                            return Ok(Some(session));
                        }
                        other => {
                            let _ = self.api.logout(&session);
                            return other.map(|_| None);
                        }
                    }
                }
                Err(ureq::Error::Status(400, response)) => {
                    let payload: serde_json::Value = response.into_json().unwrap_or_default();
                    match payload.get("error").and_then(|s| s.as_str()) {
                        Some("authorization_pending") => continue,
                        Some("slow_down") => {
                            interval += Duration::from_secs(5);
                            continue;
                        }
                        Some("access_denied") => {
                            return Err(Failure::Other("기기 연결이 거부되었습니다.".into()));
                        }
                        Some("expired_token") => {
                            return Err(Failure::Other("기기 코드가 만료되었습니다.".into()));
                        }
                        _ => return Err(Failure::Other("기기 인증 요청이 종료되었습니다.".into())),
                    }
                }
                Err(e) => return Err(e.into()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::Client;
    use std::{
        io::Write,
        path::Path,
        process::{Command, Stdio},
    };

    #[test]
    #[ignore = "requires isolated OIDC fixture on 3297 and Chrome"]
    fn oidc_consent_issues_a_scoped_revocable_session() {
        assert_eq!(local_origin(), "http://localhost:3297");
        let api = Api::new();
        let helper = Path::new(env!("CARGO_MANIFEST_DIR")).join("bench/desktop_consent.mjs");
        for decision in ["approve", "deny"] {
            let grant = Grant::start(api.clone()).unwrap();
            let mut browser = Command::new("node")
                .arg(&helper)
                .arg(decision)
                .stdin(Stdio::piped())
                .spawn()
                .unwrap();
            browser
                .stdin
                .take()
                .unwrap()
                .write_all(grant.code().as_bytes())
                .unwrap();
            assert!(browser.wait().unwrap().success());
            let result = grant.wait(&AtomicBool::new(false));
            if decision == "deny" {
                assert!(matches!(result, Err(Failure::Other(ref s)) if s.contains("거부")));
                continue;
            }
            let session = result.unwrap().unwrap();
            let client = Client::connect(api.clone(), session.clone()).unwrap();
            assert_eq!(session.username, "org-manager");
            assert_eq!(client.me.data_scope, "ORG");
            let profile: serde_json::Value = client.get("/api/my-profile").unwrap();
            assert_eq!(profile["self"]["employee"]["employeeNo"], "E002");
            api.logout(&session).unwrap();
            assert!(matches!(
                Client::connect(api.clone(), session),
                Err(Failure::Expired)
            ));
        }
        let grant = Grant::start(api).unwrap();
        assert!(grant.wait(&AtomicBool::new(true)).unwrap().is_none());
    }
}
