use crate::api::{Api, Failure, Session};
use gpui::{App, Context, Global};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::HashMap;
use std::io::Read;

#[derive(Clone, Copy, Eq, PartialEq, Hash, Debug)]
pub enum Route {
    Home,
    Profile,
    Employees,
    Organization,
    Training,
    PurchaseRequests,
    PurchaseOrders,
    Receipts,
    Submitted,
    Approvals,
    Chat,
    ChatRetention,
    Mail,
    Policies,
    Audit,
    Settings,
    Design,
}
#[derive(Clone, Deserialize, PartialEq, Eq)]
pub struct FieldGrant {
    pub read: bool,
    pub write: bool,
    pub export: bool,
}
#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Me {
    pub actor_id: String,
    pub permissions: Vec<String>,
    pub data_scope: String,
    pub fields: HashMap<String, FieldGrant>,
}
#[derive(Clone)]
pub struct Client {
    pub api: Api,
    pub session: Session,
    pub me: Me,
}
// 모든 업무가 같은 창을 쓰므로 처리 중인 쓰기는 창 닫기와 로그아웃에서도 확인한다.
static WRITES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
pub fn writing() -> bool {
    WRITES.load(std::sync::atomic::Ordering::Acquire) > 0
}
struct WriteGuard;
impl WriteGuard {
    fn begin() -> Self {
        WRITES.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        Self
    }
}
impl Drop for WriteGuard {
    fn drop(&mut self) {
        WRITES.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}
impl Client {
    pub fn connect(api: Api, session: Session) -> Result<Self, Failure> {
        let me = decode(api.authenticated(&session, "GET", "/api/me")?.call()?)?;
        Ok(Self { api, session, me })
    }
    pub fn can(&self, permission: &str) -> bool {
        self.me.permissions.iter().any(|p| p == permission)
    }
    pub fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, Failure> {
        decode(self.api.authenticated(&self.session, "GET", path)?.call()?)
    }
    pub fn post<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &impl Serialize,
    ) -> Result<T, Failure> {
        self.json("POST", path, body)
    }
    pub fn put<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &impl Serialize,
    ) -> Result<T, Failure> {
        self.json("PUT", path, body)
    }
    pub fn delete<T: DeserializeOwned>(&self, path: &str) -> Result<T, Failure> {
        let _guard = WriteGuard::begin();
        decode(
            self.api
                .authenticated(&self.session, "DELETE", path)?
                .call()?,
        )
    }
    fn json<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        body: &impl Serialize,
    ) -> Result<T, Failure> {
        let _guard = WriteGuard::begin();
        decode(
            self.api
                .authenticated(&self.session, method, path)?
                .send_json(body)?,
        )
    }
    pub fn bytes(&self, path: &str) -> Result<Vec<u8>, Failure> {
        let mut buf = Vec::new();
        self.api
            .authenticated(&self.session, "GET", path)?
            .call()?
            .into_reader()
            .read_to_end(&mut buf)
            .map_err(|_| Failure::Other("파일을 받지 못했습니다.".into()))?;
        Ok(buf)
    }
    pub fn upload<T: DeserializeOwned>(
        &self,
        path: &str,
        body: Vec<u8>,
        content_type: &str,
    ) -> Result<T, Failure> {
        let _guard = WriteGuard::begin();
        decode(
            self.api
                .authenticated(&self.session, "POST", path)?
                .set("Content-Type", content_type)
                .send_bytes(&body)?,
        )
    }
}
fn decode<T: DeserializeOwned>(r: ureq::Response) -> Result<T, Failure> {
    r.into_json()
        .map_err(|_| Failure::Other("서버 응답을 읽지 못했습니다.".into()))
}

#[derive(Default)]
pub struct AuthState {
    pub generation: u64,
    pub expired: bool,
}
impl Global for AuthState {}
type Reader = Box<dyn Fn(&App) -> Option<String>>;
#[derive(Default)]
struct Drafts(Vec<Reader>);
impl Global for Drafts {}
pub fn register_draft<T: 'static>(
    cx: &mut Context<T>,
    read: impl Fn(&T, &App) -> String + 'static,
) {
    let weak = cx.weak_entity();
    cx.default_global::<Drafts>().0.push(Box::new(move |cx| {
        weak.read_with(cx, |entity, cx| read(entity, cx))
            .ok()
            .filter(|text| !text.is_empty())
    }));
}
pub fn recovery(cx: &App) -> String {
    cx.try_global::<Drafts>()
        .map(|d| {
            d.0.iter()
                .filter_map(|f| f(cx))
                .collect::<Vec<_>>()
                .join("\n\n")
        })
        .unwrap_or_default()
}
pub fn reset_session(cx: &mut App) {
    let state = cx.default_global::<AuthState>();
    state.generation = state.generation.wrapping_add(1);
    state.expired = false;
    cx.set_global(Drafts::default());
    cx.set_global(Navigation::default());
}
#[derive(Default)]
pub struct Navigation {
    pub route: Option<Route>,
    pub revision: u64,
    target: Option<String>,
}
impl Global for Navigation {}
pub fn go(route: Route, target: Option<String>, cx: &mut App) {
    let nav = cx.default_global::<Navigation>();
    nav.route = Some(route);
    nav.target = target;
    nav.revision = nav.revision.wrapping_add(1);
}
pub fn take_target(route: Route, cx: &mut App) -> Option<String> {
    if !cx
        .try_global::<Navigation>()
        .is_some_and(|n| n.route == Some(route) && n.target.is_some())
    {
        return None;
    }
    cx.global_mut::<Navigation>().target.take()
}
pub fn run<T: 'static, R: Send + 'static>(
    cx: &mut Context<T>,
    work: impl FnOnce() -> Result<R, Failure> + Send + 'static,
    done: impl FnOnce(&mut T, Result<R, Failure>, &mut Context<T>) + 'static,
) {
    let generation = cx.global::<AuthState>().generation;
    let task = cx.background_executor().spawn(async move { work() });
    cx.spawn(async move |weak, cx| {
        let result = task.await;
        let _ = weak.update(cx, move |entity, cx| {
            if cx.global::<AuthState>().generation != generation {
                return;
            }
            if matches!(&result, Err(Failure::Expired)) {
                cx.global_mut::<AuthState>().expired = true;
                return;
            }
            done(entity, result, cx);
            cx.notify();
        });
    })
    .detach();
}
