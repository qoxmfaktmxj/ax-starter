//! 실시간 채팅 WebSocket `GET /api/chat/live`. TS `apps/worker/chat-gateway.ts`(ws 8.x)와 같은 규칙이다.
//!
//! - 업그레이드: 경로와 쿼리가 정확히 `/api/chat/live`이고 Origin이 `APP_ORIGIN`과 같아야 한다(아니면 403).
//!   LISTEN이 연결되지 않았으면 503. 세션 확인에는 cookie, authorization 머리글만 넘긴다. 401/403은 그 상태로,
//!   그 밖 오류는 503으로 거절한다. 업그레이드 요청이 아니면 426(Node 게이트웨이의 일반 HTTP 응답)이다.
//! - 연결: 메시지 최대 1024바이트, 압축(permessage-deflate) 없음. 연결 직후 `{type:"ready",employeeId}`를 먼저 보낸다.
//!   클라이언트가 보낸 텍스트, 바이너리 메시지는 1008로 닫는다. 1024바이트를 넘으면 1009로 닫고 끊는다.
//! - 알림: 이벤트마다 세션을 다시 확인한다. 401은 4401, 403은 4403, 그 밖은 1011로 닫는다.
//!   보내지 못하고 쌓인 바이트가 256 KiB를 넘으면 1013으로 닫는다.
//!   ws `bufferedAmount`에 가장 가까운 값으로, 이 연결의 송신 대기열에 넣었지만 아직 소켓 쓰기를 마치지 않은
//!   텍스트 바이트 수를 센다(tokio-tungstenite는 쓰기 버퍼 크기를 드러내지 않는다).
//! - 대기 이벤트가 128개 이상이면, LISTEN이 끊기면, 알림 본문이 `chatSignal`이 아니면 모든 연결을 1012로 닫는다.
//! - 20초마다 ping을 보내고, 직전 ping에 pong이 없던 연결은 끊는다(terminate). 이때 세션과 채팅 계정도 다시 확인한다.
//! - 닫기(close)는 ws처럼 닫기 프레임을 보내고 상대 응답을 30초까지 기다린 뒤 끊는다.

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};

use ax_auth::context;
use ax_kernel::{ApiProblem, Config};
use axum::{
    body::{Body, Bytes},
    extract::{
        FromRequestParts, Request, State,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde_json::json;
use sqlx::PgPool;
use tokio::{
    sync::{Notify, mpsc},
    task::JoinSet,
    time::{Instant, sleep_until},
};
use uuid::Uuid;

use super::{dto::Signal, listener, service};

const LIVE_PATH: &str = "/api/chat/live";
const MAX_PAYLOAD: usize = 1024;
const MAX_BUFFERED: usize = 256 * 1024;
const MAX_PENDING: usize = 128;
const HEARTBEAT: Duration = Duration::from_secs(20);
/// ws `closeTimeout`.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(30);

/// 연결 작업에 보내는 일.
enum Out {
    Text(String),
    Ping,
    Close(u16),
}

/// 연결 하나(TS `Peer`).
struct Peer {
    headers: HeaderMap,
    actor_id: Uuid,
    employee_id: Uuid,
    alive: AtomicBool,
    /// ws `readyState === OPEN`. 닫기를 시작하거나 상대가 닫으면 false다.
    open: AtomicBool,
    /// 송신 대기열에 있고 아직 소켓에 쓰지 않은 텍스트 바이트 수(`bufferedAmount` 대응).
    buffered: AtomicUsize,
    out: mpsc::UnboundedSender<Out>,
    /// ws `terminate()`.
    kill: Notify,
}

impl Peer {
    fn is_open(&self) -> bool {
        self.open.load(Ordering::SeqCst)
    }

    fn send_text(&self, text: String) {
        self.buffered.fetch_add(text.len(), Ordering::SeqCst);
        if self.out.send(Out::Text(text)).is_err() {
            self.kill.notify_one();
        }
    }

    /// ws `close(code)`: 열려 있을 때만 닫기 프레임을 보낸다.
    fn close(&self, code: u16) {
        if self.open.swap(false, Ordering::SeqCst) && self.out.send(Out::Close(code)).is_err() {
            self.kill.notify_one();
        }
    }

    fn terminate(&self) {
        self.open.store(false, Ordering::SeqCst);
        self.kill.notify_one();
    }

    /// TS `closeFor(ws, error)`.
    fn close_for(&self, problem: &ApiProblem) {
        self.close(match problem.status {
            StatusCode::UNAUTHORIZED => 4401,
            StatusCode::FORBIDDEN => 4403,
            _ => 1011,
        });
    }
}

struct Job {
    signal: Signal,
    clients: Vec<Arc<Peer>>,
}

/// 실시간 채팅 게이트웨이 상태. ax-server가 시작할 때 [`Hub::start`]로 한 번 만든다.
pub struct Hub {
    pool: PgPool,
    config: Arc<Config>,
    peers: Mutex<HashMap<u64, Arc<Peer>>>,
    next_id: AtomicU64,
    listening: AtomicBool,
    pending: AtomicUsize,
    queue: mpsc::UnboundedSender<Job>,
}

impl Hub {
    /// LISTEN 연결, 알림 처리, 20초 heartbeat 작업을 띄운다.
    pub fn start(pool: PgPool, config: Arc<Config>) -> Arc<Self> {
        let (queue, jobs) = mpsc::unbounded_channel();
        let hub = Arc::new(Self {
            pool,
            config,
            peers: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(0),
            listening: AtomicBool::new(false),
            pending: AtomicUsize::new(0),
            queue,
        });
        tokio::spawn(Arc::clone(&hub).dispatcher(jobs));
        tokio::spawn(listener::run(Arc::clone(&hub)));
        tokio::spawn(Arc::clone(&hub).heartbeat());
        hub
    }

    /// LISTEN 전용 연결의 접속 옵션(API 풀과 같은 DB, 같은 세션 설정).
    pub(super) fn pool(&self) -> &PgPool {
        &self.pool
    }

    fn listening(&self) -> bool {
        self.listening.load(Ordering::SeqCst)
    }

    fn peers(&self) -> Vec<Arc<Peer>> {
        self.peers
            .lock()
            .map(|peers| peers.values().cloned().collect())
            .unwrap_or_default()
    }

    /// TS `disconnect()`: 모든 연결을 1012로 닫는다.
    fn disconnect(&self) {
        for peer in self.peers() {
            peer.close(1012);
        }
    }

    /// LISTEN을 시작했다.
    pub(super) fn connected(&self) {
        self.listening.store(true, Ordering::SeqCst);
    }

    /// TS `lost()`: LISTEN 연결을 잃었다.
    pub(super) fn lost(&self) {
        self.listening.store(false, Ordering::SeqCst);
        self.disconnect();
    }

    /// TS `pg.on("notification")`.
    pub(super) fn notified(&self, payload: &str) {
        if payload.is_empty() {
            return;
        }
        let clients = self.peers();
        if clients.is_empty() {
            return;
        }
        let Some(signal) = Signal::parse(payload) else {
            self.disconnect();
            return;
        };
        if self.pending.load(Ordering::SeqCst) >= MAX_PENDING {
            self.disconnect();
            return;
        }
        self.pending.fetch_add(1, Ordering::SeqCst);
        if self.queue.send(Job { signal, clients }).is_err() {
            self.pending.fetch_sub(1, Ordering::SeqCst);
        }
    }

    /// TS `tail` 사슬: 알림을 받은 순서대로 하나씩 보낸다. 실패하면 모든 연결을 닫는다.
    async fn dispatcher(self: Arc<Self>, mut jobs: mpsc::UnboundedReceiver<Job>) {
        while let Some(job) = jobs.recv().await {
            if self.dispatch(job).await.is_err() {
                self.disconnect();
            }
            self.pending.fetch_sub(1, Ordering::SeqCst);
        }
    }

    /// TS `dispatch(event, clients)`.
    async fn dispatch(self: &Arc<Self>, job: Job) -> Result<(), ApiProblem> {
        let Job {
            signal,
            mut clients,
        } = job;
        if clients.is_empty() {
            return Ok(());
        }
        match &signal {
            Signal::Read { employee_id, .. } | Signal::Notifications { employee_id, .. } => {
                clients.retain(|peer| peer.employee_id.to_string() == *employee_id);
            }
            Signal::Room { room_id } | Signal::Message { room_id, .. } => {
                let mut online: Vec<Uuid> = clients.iter().map(|peer| peer.employee_id).collect();
                online.sort_unstable();
                online.dedup();
                let recipients = service::live_recipients(&self.pool, room_id, &online).await?;
                clients.retain(|peer| recipients.contains(&peer.employee_id));
            }
            Signal::Retention => {}
        }
        let signal = Arc::new(signal);
        let mut sends = JoinSet::new();
        for peer in clients {
            let hub = Arc::clone(self);
            let signal = Arc::clone(&signal);
            sends.spawn(async move { hub.deliver(&peer, &signal).await });
        }
        while sends.join_next().await.is_some() {}
        Ok(())
    }

    async fn deliver(&self, peer: &Peer, signal: &Signal) {
        if !peer.is_open() {
            return;
        }
        if peer.buffered.load(Ordering::SeqCst) > MAX_BUFFERED {
            peer.close(1013);
            return;
        }
        let payload = match self.session(peer).await {
            Ok(session) => service::delivery(&self.pool, &session, signal).await,
            Err(problem) => Err(problem),
        };
        match payload {
            Ok(Some(payload)) => {
                if peer.is_open() {
                    peer.send_text(payload.to_string());
                }
            }
            Ok(None) => {}
            Err(problem) => peer.close_for(&problem),
        }
    }

    /// TS `session(peer)`: 연결할 때와 같은 계정, 같은 직원이어야 한다.
    async fn session(&self, peer: &Peer) -> Result<ax_kernel::actor::Actor, ApiProblem> {
        let session = context::resolve(&self.pool, &peer.headers, &self.config).await?;
        if session.actor_id != peer.actor_id || session.employee_id != Some(peer.employee_id) {
            return Err(ApiProblem::forbidden("채팅 계정이 변경되었습니다."));
        }
        Ok(session)
    }

    /// TS heartbeat(chat-gateway.ts:194-207).
    async fn heartbeat(self: Arc<Self>) {
        let mut interval = tokio::time::interval_at(Instant::now() + HEARTBEAT, HEARTBEAT);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            for peer in self.peers() {
                if !peer.alive.load(Ordering::SeqCst) {
                    peer.terminate();
                    continue;
                }
                if !peer.is_open() {
                    continue;
                }
                peer.alive.store(false, Ordering::SeqCst);
                if peer.out.send(Out::Ping).is_err() {
                    peer.kill.notify_one();
                }
                let hub = Arc::clone(&self);
                tokio::spawn(async move {
                    let checked = match hub.session(&peer).await {
                        Ok(session) => service::identity(&hub.pool, &session).await.map(|_| ()),
                        Err(problem) => Err(problem),
                    };
                    if let Err(problem) = checked {
                        peer.close_for(&problem);
                    }
                });
            }
        }
    }

    /// 연결을 등록한다. 업그레이드 전 마지막 `listening` 확인과 등록 사이에 LISTEN을 잃었으면
    /// `lost()`가 이 연결을 보지 못했으므로 여기서 1012로 닫는다.
    fn register(&self, peer: &Arc<Peer>) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut peers) = self.peers.lock() {
            peers.insert(id, Arc::clone(peer));
        }
        if !self.listening() {
            peer.close(1012);
        }
        id
    }

    /// 업그레이드가 끝난 연결(TS `handleUpgrade` 콜백).
    async fn serve(
        self: Arc<Self>,
        socket: WebSocket,
        headers: HeaderMap,
        account: service::Account,
    ) {
        tracing::info!(actor_id = %account.id, "ws_upgrade");
        let (out, outbox) = mpsc::unbounded_channel();
        let peer = Arc::new(Peer {
            headers,
            actor_id: account.id,
            employee_id: account.employee_id,
            alive: AtomicBool::new(true),
            open: AtomicBool::new(true),
            buffered: AtomicUsize::new(0),
            out,
            kill: Notify::new(),
        });
        // 등록 전에 대기열에 넣어 어떤 알림보다 먼저 나간다.
        peer.send_text(json!({ "type": "ready", "employeeId": account.employee_id }).to_string());
        let id = self.register(&peer);
        connection(socket, &peer, outbox).await;
        peer.open.store(false, Ordering::SeqCst);
        if let Ok(mut peers) = self.peers.lock() {
            peers.remove(&id);
        }
    }
}

/// 닫기 대기 시한까지 기다린다. 시한이 없으면 끝나지 않는다.
async fn until(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

/// 한 연결의 송수신. 끝나면 소켓을 버린다(닫기 응답을 받았거나, 끊겼거나, terminate, 닫기 시한).
async fn connection(mut socket: WebSocket, peer: &Peer, mut outbox: mpsc::UnboundedReceiver<Out>) {
    let mut deadline: Option<Instant> = None;
    loop {
        let out = tokio::select! {
            out = outbox.recv() => out,
            message = socket.recv() => {
                match message {
                    Some(Ok(Message::Text(_) | Message::Binary(_))) => peer.close(1008),
                    Some(Ok(Message::Pong(_))) => peer.alive.store(true, Ordering::SeqCst),
                    // tungstenite가 ping에는 pong, 닫기에는 닫기 응답을 보낸다.
                    Some(Ok(Message::Ping(_))) => {}
                    Some(Ok(Message::Close(_))) => peer.open.store(false, Ordering::SeqCst),
                    Some(Err(error)) => {
                        // ws는 maxPayload 초과를 1009로 닫고 error 이벤트에서 terminate한다.
                        if is_too_large(&error) && peer.open.swap(false, Ordering::SeqCst) {
                            let frame = close_frame(1009);
                            let _ = tokio::time::timeout(Duration::from_secs(1), socket.send(frame)).await;
                        }
                        return;
                    }
                    None => return,
                }
                continue;
            }
            () = peer.kill.notified() => return,
            () = until(deadline) => return,
        };
        let Some(out) = out else { return };
        let (message, text_len) = match out {
            Out::Text(text) => {
                let length = text.len();
                (Message::Text(text.into()), length)
            }
            Out::Ping => (Message::Ping(Bytes::new()), 0),
            Out::Close(code) => {
                deadline.get_or_insert_with(|| Instant::now() + CLOSE_TIMEOUT);
                (close_frame(code), 0)
            }
        };
        let closing = deadline.is_some() && !matches!(message, Message::Close(_));
        // 닫기를 시작한 뒤의 텍스트와 ping은 ws처럼 보내지 않는다.
        let sent = if closing {
            true
        } else {
            tokio::select! {
                sent = socket.send(message) => sent.is_ok(),
                () = peer.kill.notified() => false,
                () = until(deadline) => false,
            }
        };
        peer.buffered.fetch_sub(text_len, Ordering::SeqCst);
        if !sent {
            return;
        }
    }
}

fn close_frame(code: u16) -> Message {
    Message::Close(Some(CloseFrame {
        code,
        reason: "".into(),
    }))
}

fn is_too_large(error: &axum::Error) -> bool {
    use std::error::Error as _;
    let mut source = error.source();
    while let Some(inner) = source {
        if let Some(error) = inner.downcast_ref::<tungstenite::Error>() {
            return matches!(error, tungstenite::Error::Capacity(_));
        }
        source = inner.source();
    }
    false
}

/// 응답 본문 없이 상태만 보낸다(TS `refuse(status, reason)`: `Connection: close`).
fn refuse(status: StatusCode) -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("close"));
    response
}

/// Node http 서버가 upgrade 이벤트로 넘기는 요청: `Connection`에 upgrade가 있고 `Upgrade` 머리글이 있다.
fn is_upgrade(headers: &HeaderMap) -> bool {
    headers.contains_key(header::UPGRADE)
        && headers
            .get_all(header::CONNECTION)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .flat_map(|value| value.split(','))
            .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
}

// OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
// TS chat-gateway.ts:139-188 upgrade 처리.
#[utoipa::path(get, path = "/api/chat/live", tag = "chat", operation_id = "chatLive",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status = 101), (status = 400), (status = 401), (status = 403),
        (status = 426), (status = 503)))]
pub(super) async fn live(State(hub): State<Arc<Hub>>, request: Request) -> Response {
    let (mut parts, _) = request.into_parts();
    if !is_upgrade(&parts.headers) {
        return StatusCode::UPGRADE_REQUIRED.into_response();
    }
    let exact_path = parts.uri.path_and_query().map(|path| path.as_str()) == Some(LIVE_PATH);
    let same_origin = parts
        .headers
        .get(header::ORIGIN)
        .is_some_and(|origin| origin.as_bytes() == hub.config.app_origin.as_bytes());
    if !exact_path || !same_origin {
        return refuse(StatusCode::FORBIDDEN);
    }
    if !hub.listening() {
        return refuse(StatusCode::SERVICE_UNAVAILABLE);
    }
    // Node `request.headers`처럼 여러 Cookie 머리글은 "; "로 잇고, Authorization은 첫 값만 쓴다.
    let mut headers = HeaderMap::new();
    let cookies: Vec<&[u8]> = parts
        .headers
        .get_all(header::COOKIE)
        .iter()
        .map(HeaderValue::as_bytes)
        .collect();
    if !cookies.is_empty()
        && let Ok(value) = HeaderValue::from_bytes(&cookies.join(&b"; "[..]))
    {
        headers.insert(header::COOKIE, value);
    }
    if let Some(value) = parts.headers.get(header::AUTHORIZATION) {
        headers.insert(header::AUTHORIZATION, value.clone());
    }
    let identity = match context::resolve(&hub.pool, &headers, &hub.config).await {
        Ok(session) => service::identity(&hub.pool, &session).await,
        Err(problem) => Err(problem),
    };
    let account = match identity {
        Ok(account) => account,
        Err(problem)
            if matches!(
                problem.status,
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
            ) =>
        {
            return refuse(problem.status);
        }
        Err(_) => return refuse(StatusCode::SERVICE_UNAVAILABLE),
    };
    if !hub.listening() {
        return refuse(StatusCode::SERVICE_UNAVAILABLE);
    }
    // ws `handleUpgrade`의 요청 검사(키, 버전) 실패는 400이다.
    let Ok(upgrade) = WebSocketUpgrade::from_request_parts(&mut parts, &()).await else {
        return refuse(StatusCode::BAD_REQUEST);
    };
    upgrade
        .max_message_size(MAX_PAYLOAD)
        .max_frame_size(MAX_PAYLOAD)
        .on_upgrade(move |socket| hub.serve(socket, headers, account))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    };

    use ax_kernel::Config;
    use sqlx::PgPool;
    use tokio::sync::{Notify, mpsc};
    use uuid::Uuid;

    use super::{Hub, Out, Peer};

    fn hub(listening: bool) -> Hub {
        let config = Config::from_lookup(|key| match key {
            "APP_PROFILE" => Some("test".to_owned()),
            "APP_ORIGIN" => Some("http://portal:8080".to_owned()),
            "DATABASE_URL" => Some("postgres://unused".to_owned()),
            "BETTER_AUTH_SECRET" => Some("unit-test-secret-0123456789012345678901".to_owned()),
            "OIDC_CLIENT_SECRET" => Some("unused".to_owned()),
            "OIDC_ISSUER" => Some("http://unused".to_owned()),
            _ => None,
        })
        .unwrap();
        Hub {
            pool: PgPool::connect_lazy("postgres://unused").unwrap(),
            config: Arc::new(config),
            peers: Mutex::new(std::collections::HashMap::new()),
            next_id: AtomicU64::new(0),
            listening: AtomicBool::new(listening),
            pending: AtomicUsize::new(0),
            queue: mpsc::unbounded_channel().0,
        }
    }

    fn peer() -> (Arc<Peer>, mpsc::UnboundedReceiver<Out>) {
        let (out, outbox) = mpsc::unbounded_channel();
        let peer = Arc::new(Peer {
            headers: axum::http::HeaderMap::new(),
            actor_id: Uuid::new_v4(),
            employee_id: Uuid::new_v4(),
            alive: AtomicBool::new(true),
            open: AtomicBool::new(true),
            buffered: AtomicUsize::new(0),
            out,
            kill: Notify::new(),
        });
        (peer, outbox)
    }

    /// 업그레이드 확인 뒤 등록 전에 LISTEN을 잃었으면 등록하면서 1012로 닫는다.
    #[tokio::test]
    async fn register_closes_when_listen_was_lost() {
        let hub = hub(false);
        let (peer, mut outbox) = peer();
        hub.register(&peer);
        assert!(matches!(outbox.try_recv(), Ok(Out::Close(1012))));
        assert!(!peer.open.load(Ordering::SeqCst));

        let hub = self::hub(true);
        let (peer, mut outbox) = self::peer();
        hub.register(&peer);
        assert!(outbox.try_recv().is_err());
        assert!(peer.open.load(Ordering::SeqCst));
        assert_eq!(hub.peers().len(), 1);
    }
}
