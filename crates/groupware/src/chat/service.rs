//! 채팅 업무 규칙. TS `packages/server/chat/service.ts`.
//!
//! 계정 확인(`actor()`, service.ts:44-70)은 `app_users`를 쓰기 경로에서 FOR UPDATE, 조회 경로에서 FOR SHARE로
//! 잠그고 다시 읽는다([`write::reload`]의 [`RowLock::Update`], [`RowLock::Share`]). TS 채팅은 advisory actor 잠금을
//! 잡지 않으므로 Rust도 잡지 않는다. 같은 계정의 동시 명령은 TS와 Rust 모두 같은 행 잠금으로 직렬화된다.

use std::{
    collections::{BTreeSet, HashSet},
    sync::LazyLock,
};

use ax_auth::policy::{self, CHAT_ROLES};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{Tx, db_error},
    write::{self, RowLock},
};
use axum::http::StatusCode;
use regex::Regex;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use super::dto::{
    ChatCommand, ChatQuery, ChatReply, ChatView, History, Member, Message, PeopleView, Person,
    ReadReceipt, ReadReply, RetentionView, RoomSummary, RoomView, RoomsView, Signal, uuid_of,
};

const NO_PERMISSION: &str = "채팅을 사용할 권한이 없습니다.";
const NO_ROOM: &str = "참여 중인 대화방을 찾을 수 없습니다.";
/// 한 메시지에서 조회하는 멘션 후보 수의 상한(service.ts:357).
const MAX_MENTIONS: usize = 50;

fn role_policy(role_code: &str) -> BTreeSet<Permission> {
    policy::for_role(role_code).permissions
}

fn chat_roles() -> Vec<String> {
    CHAT_ROLES.iter().map(|role| (*role).to_owned()).collect()
}

/// 재조회한 채팅 계정(TS `actor()` 결과).
#[derive(Debug, Clone)]
pub struct Account {
    pub id: Uuid,
    pub employee_id: Uuid,
    role: String,
    version: i32,
}

/// TS `actor(tx, ctx, writing)`. 요청 시점 `chat.use`와 직원 연결, 현재 계정(활성, 같은 직원, 같은 권한 버전,
/// 채팅 역할), 재직 중인 직원을 모두 확인한다. 하나라도 아니면 403 "채팅을 사용할 권한이 없습니다.".
async fn account(tx: &mut Tx, session: &Actor, lock: RowLock) -> Result<Account, ApiProblem> {
    let denied = || ApiProblem::forbidden(NO_PERMISSION);
    let employee_id = session
        .employee_id
        .filter(|_| policy::can(session, Permission::ChatUse))
        .ok_or_else(denied)?;
    let current = write::reload(tx, session, lock, role_policy)
        .await?
        .ok_or_else(denied)?;
    if current.employee_id != Some(employee_id)
        || current.authz_version != session.authz_version
        || !CHAT_ROLES.contains(&current.role_code.as_str())
    {
        return Err(denied());
    }
    let active = sqlx::query_file_scalar!("src/chat/sql/employee_active.sql", employee_id)
        .fetch_one(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    if !active {
        return Err(denied());
    }
    Ok(Account {
        id: session.actor_id,
        employee_id,
        role: current.role_code,
        version: session.authz_version,
    })
}

async fn begin(pool: &PgPool) -> Result<Tx, ApiProblem> {
    ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))
}

/// 성공이면 커밋, 오류면 롤백(실패는 로그만)한다.
async fn finish<T>(tx: Tx, result: Result<T, ApiProblem>) -> Result<T, ApiProblem> {
    match result {
        Ok(value) => {
            tx.commit().await.map_err(|error| db_error(&error))?;
            Ok(value)
        }
        Err(problem) => {
            if let Err(error) = tx.rollback().await {
                tracing::error!(%error, "rollback failed");
            }
            Err(problem)
        }
    }
}

/// TS `chatIdentity(ctx)`: 조회 경로의 계정 확인(WebSocket 연결과 heartbeat).
pub async fn identity(pool: &PgPool, session: &Actor) -> Result<Account, ApiProblem> {
    let mut tx = begin(pool).await?;
    let result = account(&mut tx, session, RowLock::Share).await;
    finish(tx, result).await
}

/// 보관 설정(service.ts:238-250). `expired`는 `expired_through`의 Postgres 문자열이다.
struct Settings {
    days: i32,
    version: i32,
    expired: Option<String>,
}

impl Settings {
    /// TS `expiration(settings)`가 경계를 두는가(30일이거나 expired_through가 있다).
    fn bounded(&self) -> bool {
        self.days == 30 || self.expired.is_some()
    }
}

async fn settings(tx: &mut Tx) -> Result<Settings, ApiProblem> {
    sqlx::query_file_as!(Settings, "src/chat/sql/policy.sql")
        .fetch_optional(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?
        .ok_or_else(|| {
            tracing::error!("missing chat retention policy");
            ApiProblem::internal()
        })
}

async fn summaries(
    tx: &mut Tx,
    employee_id: Uuid,
    settings: &Settings,
    room_id: Option<Uuid>,
) -> Result<Vec<RoomSummary>, ApiProblem> {
    sqlx::query_file_as!(
        RoomSummary,
        "src/chat/sql/rooms.sql",
        employee_id,
        room_id,
        settings.days,
        settings.expired
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))
}

struct Membership {
    id: Uuid,
    title: String,
    last_seq: i32,
    from_seq: i32,
}

/// TS `membership(tx, employeeId, id, writing)`: 참여 중인 방이 아니면 404.
async fn membership(
    tx: &mut Tx,
    employee_id: Uuid,
    room_id: &str,
    writing: bool,
) -> Result<Membership, ApiProblem> {
    let room_id = uuid_of(room_id)?;
    let row = if writing {
        sqlx::query_file_as!(
            Membership,
            "src/chat/sql/membership_update.sql",
            room_id,
            employee_id
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_file_as!(
            Membership,
            "src/chat/sql/membership_share.sql",
            room_id,
            employee_id
        )
        .fetch_optional(&mut **tx)
        .await
    }
    .map_err(|error| db_error(&error))?;
    row.ok_or_else(|| ApiProblem::not_found(NO_ROOM))
}

async fn notify(tx: &mut Tx, signal: &Signal) -> Result<(), ApiProblem> {
    let payload = command::stringify(&signal.to_json());
    sqlx::query_file!("src/chat/sql/notify.sql", payload)
        .execute(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    Ok(())
}

/// TS `queryChat(ctx, input)`. 입력 검사는 호출 측(route)이 먼저 한다.
pub(crate) async fn query(
    pool: &PgPool,
    session: &Actor,
    input: ChatQuery,
) -> Result<ChatView, ApiProblem> {
    let mut tx = begin(pool).await?;
    let result = query_in(&mut tx, session, input).await;
    finish(tx, result).await
}

async fn query_in(tx: &mut Tx, session: &Actor, input: ChatQuery) -> Result<ChatView, ApiProblem> {
    let a = account(tx, session, RowLock::Share).await?;
    // 사람 찾기 밖의 조회는 보관 설정을 먼저 읽는다(service.ts:280).
    match input {
        ChatQuery::People { q } => {
            let mut people = sqlx::query_file_as!(
                Person,
                "src/chat/sql/people.sql",
                a.employee_id,
                q,
                &chat_roles()
            )
            .fetch_all(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
            let has_more = people.len() > 30;
            people.truncate(30);
            Ok(ChatView::People(PeopleView { people, has_more }))
        }
        ChatQuery::Retention => {
            let settings = settings(tx).await?;
            if !role_policy(&a.role).contains(&Permission::ChatRetentionManage) {
                return Err(ApiProblem::forbidden(NO_PERMISSION));
            }
            Ok(ChatView::Retention(RetentionView {
                days: settings.days,
                version: settings.version,
            }))
        }
        ChatQuery::Rooms => {
            let settings = settings(tx).await?;
            Ok(ChatView::Rooms(RoomsView {
                rooms: summaries(tx, a.employee_id, &settings, None).await?,
                employee_id: a.employee_id,
            }))
        }
        ChatQuery::Room { room_id, before } => {
            let settings = settings(tx).await?;
            let room = membership(tx, a.employee_id, &room_id, false).await?;
            let people = sqlx::query_file_as!(
                Member,
                "src/chat/sql/room_people.sql",
                room.id,
                &chat_roles()
            )
            .fetch_all(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
            // before는 검사에서 2147483647 이하다.
            let before = before.and_then(|before| i32::try_from(before).ok());
            let mut messages = sqlx::query_file_as!(
                Message,
                "src/chat/sql/messages.sql",
                room.id,
                room.from_seq,
                before,
                settings.days,
                settings.expired
            )
            .fetch_all(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
            let has_older = messages.len() > 50;
            messages.truncate(50);
            messages.reverse();
            Ok(ChatView::Room(RoomView {
                id: room.id,
                title: room.title,
                people,
                messages,
                has_older,
            }))
        }
    }
}

/// 초대 대상이 모두 채팅 명부에 있어야 한다(service.ts:325-354). `ids`는 요청 원문(중복 제거, 정렬)이다.
async fn invite(
    tx: &mut Tx,
    room_id: Uuid,
    ids: &[String],
    from_seq: i32,
    last_seq: i32,
) -> Result<(), ApiProblem> {
    let parsed = ids
        .iter()
        .map(|id| uuid_of(id))
        .collect::<Result<Vec<_>, _>>()?;
    let targets =
        sqlx::query_file_scalar!("src/chat/sql/invite_targets.sql", &parsed, &chat_roles())
            .fetch_all(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
    // 대소문자만 다른 같은 직원은 원문 개수와 달라 422다(TS 문자열 비교와 같다).
    if targets.len() != ids.len() {
        return Err(ApiProblem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "INVALID_MEMBER",
            "재직 중이며 채팅 계정이 연결된 직원을 선택하세요.",
        ));
    }
    sqlx::query_file!(
        "src/chat/sql/members_insert.sql",
        room_id,
        &parsed,
        from_seq,
        last_seq
    )
    .execute(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(())
}

/// `/\[([A-Za-z0-9-]{1,20})\]/g`의 첫 묶음들(앞에서부터 겹치지 않게).
fn bracketed_numbers(body: &str) -> Vec<&str> {
    let bytes = body.as_bytes();
    let mut found = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'[' {
            let start = index + 1;
            let run = bytes[start..]
                .iter()
                .take_while(|byte| byte.is_ascii_alphanumeric() || **byte == b'-')
                .count();
            if (1..=20).contains(&run) && bytes.get(start + run) == Some(&b']') {
                found.push(&body[start..start + run]);
                index = start + run + 1;
                continue;
            }
        }
        index += 1;
    }
    found
}

/// `[\p{L}\p{N}_@]`(멘션 `@` 앞에 올 수 없는 문자, service.ts:379의 lookbehind).
static WORD_BEFORE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}_@]$").ok());

/// `/(?<![\p{L}\p{N}_@])@/gu`가 찾는 `@`의 바이트 위치.
fn mention_starts(body: &str) -> Vec<usize> {
    let Some(word) = WORD_BEFORE.as_ref() else {
        return Vec::new();
    };
    let mut previous: Option<char> = None;
    let mut starts = Vec::new();
    let mut buffer = [0_u8; 4];
    for (index, c) in body.char_indices() {
        if c == '@' && previous.is_none_or(|before| !word.is_match(before.encode_utf8(&mut buffer)))
        {
            starts.push(index);
        }
        previous = Some(c);
    }
    starts
}

struct Candidate {
    id: Uuid,
    name: String,
    employee_no: String,
}

/// TS `resolveMentions`: 보낸 시점 방 참여자 중 `@이름[사번]`으로 시작하는 위치가 있는 직원.
async fn resolve_mentions(tx: &mut Tx, room_id: Uuid, body: &str) -> Result<Vec<Uuid>, ApiProblem> {
    if !body.contains('@') {
        return Ok(Vec::new());
    }
    let mut numbers: Vec<String> = Vec::new();
    for number in bracketed_numbers(body) {
        if !numbers.iter().any(|seen| seen == number) {
            numbers.push(number.to_owned());
        }
    }
    numbers.truncate(MAX_MENTIONS);
    if numbers.is_empty() {
        return Ok(Vec::new());
    }
    let candidates = sqlx::query_file_as!(
        Candidate,
        "src/chat/sql/mention_candidates.sql",
        room_id,
        &numbers,
        &chat_roles()
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let starts = mention_starts(body);
    Ok(candidates
        .into_iter()
        .filter(|person| {
            let token = format!("@{}[{}]", person.name, person.employee_no);
            starts
                .iter()
                .any(|at| body.get(*at..).is_some_and(|rest| rest.starts_with(&token)))
        })
        .map(|person| person.id)
        .collect())
}

/// 버전 값은 int4 열과 비교한다. 범위 밖 값은 TS(Postgres 22003 오류)처럼 500이다.
fn int4(value: i64) -> Result<i32, ApiProblem> {
    i32::try_from(value).map_err(|_| {
        tracing::error!(value, "chat version out of int4 range");
        ApiProblem::internal()
    })
}

/// TS `apply(tx, employeeId, cmd)`.
async fn apply(tx: &mut Tx, employee_id: Uuid, cmd: &ChatCommand) -> Result<ChatReply, ApiProblem> {
    match cmd {
        ChatCommand::Retention { days, version, .. } => {
            let days = int4(*days)?;
            let version = int4(*version)?;
            let row = sqlx::query_file!("src/chat/sql/retention_update.sql", days, version)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?
                .ok_or_else(|| {
                    ApiProblem::conflict("보관 설정이 변경됐습니다. 다시 조회하세요.", "CONFLICT")
                })?;
            Ok(ChatReply {
                days: Some(row.days),
                version: Some(row.version),
                ..ChatReply::default()
            })
        }
        ChatCommand::Create {
            title,
            employee_ids,
            ..
        } => {
            let me = employee_id.to_string();
            let others: Vec<String> = employee_ids
                .iter()
                .filter(|id| **id != me)
                .cloned()
                .collect();
            if others.is_empty() {
                return Err(ApiProblem::new(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "INVALID_MEMBER",
                    "다른 직원을 한 명 이상 선택하세요.",
                ));
            }
            let room_id = sqlx::query_file_scalar!("src/chat/sql/room_insert.sql", title)
                .fetch_one(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
            let members: Vec<String> = std::iter::once(me).chain(others).collect();
            invite(tx, room_id, &members, 1, 0).await?;
            Ok(ChatReply {
                room_id: Some(room_id),
                ..ChatReply::default()
            })
        }
        ChatCommand::Notifications {
            room_id,
            mode,
            version,
            ..
        } => {
            let room = membership(tx, employee_id, room_id, true).await?;
            let version = int4(*version)?;
            let saved = sqlx::query_file_scalar!(
                "src/chat/sql/notifications_update.sql",
                mode.as_str(),
                room.id,
                employee_id,
                version
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?
            .ok_or_else(|| {
                ApiProblem::conflict(
                    "다른 기기에서 알림 설정을 변경했습니다. 현재 설정을 확인하세요.",
                    "CONFLICT",
                )
            })?;
            Ok(ChatReply {
                room_id: Some(room.id),
                version: Some(saved),
                ..ChatReply::default()
            })
        }
        ChatCommand::Invite {
            room_id,
            employee_ids,
            history,
            ..
        } => {
            let room = membership(tx, employee_id, room_id, true).await?;
            let from_seq = if *history == History::All {
                1
            } else {
                room.last_seq + 1
            };
            invite(tx, room.id, employee_ids, from_seq, room.last_seq).await?;
            Ok(ChatReply {
                room_id: Some(room.id),
                ..ChatReply::default()
            })
        }
        ChatCommand::Send { room_id, body, .. } => {
            let room = membership(tx, employee_id, room_id, true).await?;
            let mentioned = resolve_mentions(tx, room.id, body).await?;
            let seq = room.last_seq + 1;
            sqlx::query_file!(
                "src/chat/sql/message_insert.sql",
                room.id,
                employee_id,
                seq,
                body,
                &mentioned
            )
            .execute(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
            sqlx::query_file!("src/chat/sql/room_touch.sql", room.id, seq)
                .execute(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
            Ok(ChatReply {
                room_id: Some(room.id),
                seq: Some(seq),
                ..ChatReply::default()
            })
        }
    }
}

/// TS `changeChat(ctx, input)`. 순서: `chatCommand.parse`(422), 계정 FOR UPDATE(403), 보관 권한(403),
/// 같은 요청 ID 재전송(권한 버전 403, 다른 해시 409 CONFLICT, 같으면 저장 결과), 처음이면 실행, 결과 저장,
/// 성공 감사, 같은 트랜잭션 안 알림.
pub async fn change(pool: &PgPool, session: &Actor, input: &Value) -> Result<Value, ApiProblem> {
    let cmd = ChatCommand::parse(input)?;
    let mut tx = begin(pool).await?;
    let result = change_in(&mut tx, session, &cmd).await;
    finish(tx, result).await
}

async fn change_in(tx: &mut Tx, session: &Actor, cmd: &ChatCommand) -> Result<Value, ApiProblem> {
    let a = account(tx, session, RowLock::Update).await?;
    if matches!(cmd, ChatCommand::Retention { .. })
        && !role_policy(&a.role).contains(&Permission::ChatRetentionManage)
    {
        return Err(ApiProblem::forbidden(NO_PERMISSION));
    }
    let operation = cmd.operation();
    let employee = a.employee_id.to_string();
    let hash = command::digest(&cmd.hash_input(&employee));
    if let Some(prior) = command::lookup(tx, a.id, operation, cmd.request_id()).await? {
        if prior.authz_version != a.version {
            return Err(ApiProblem::forbidden(NO_PERMISSION));
        }
        if prior.payload_hash != hash {
            return Err(ApiProblem::conflict(
                "이미 사용한 요청 ID입니다.",
                "CONFLICT",
            ));
        }
        if let Some(room_id) = prior.result.get("roomId").and_then(Value::as_str) {
            membership(tx, a.employee_id, room_id, false).await?;
        }
        return Ok(prior.result);
    }
    let reply = apply(tx, a.employee_id, cmd).await?;
    let result = serde_json::to_value(&reply).map_err(|_| ApiProblem::internal())?;
    command::store(
        tx,
        a.id,
        operation,
        cmd.request_id(),
        &hash,
        a.version,
        200,
        &result,
    )
    .await?;
    let mut subject_ids: Vec<String> = reply.room_id.iter().map(Uuid::to_string).collect();
    let changed_fields = match cmd {
        ChatCommand::Create { employee_ids, .. } => {
            subject_ids.extend(employee_ids.iter().cloned());
            Vec::new()
        }
        ChatCommand::Invite {
            employee_ids,
            history,
            ..
        } => {
            subject_ids.extend(employee_ids.iter().cloned());
            let history = if *history == History::All {
                "all"
            } else {
                "sinceInvite"
            };
            vec![format!("history={history}")]
        }
        ChatCommand::Retention { days, .. } => vec![format!("days={days}")],
        ChatCommand::Send { .. } | ChatCommand::Notifications { .. } => Vec::new(),
    };
    let mut event = AuditEvent::new(session, operation, AuditOutcome::Success);
    event.actor_id = Some(a.id);
    event.subject_ids = subject_ids;
    event.changed_fields = changed_fields;
    event.source = "groupware";
    audit::write(tx, event).await?;
    let signal = match (cmd, reply.room_id) {
        (ChatCommand::Retention { .. }, _) => Some(Signal::Retention),
        (ChatCommand::Notifications { room_id, .. }, _) => Some(Signal::Notifications {
            room_id: room_id.clone(),
            employee_id: employee,
        }),
        (ChatCommand::Send { .. }, Some(room_id)) if reply.seq.is_some() => Some(Signal::Message {
            room_id: room_id.to_string(),
            seq: i64::from(reply.seq.unwrap_or_default()),
        }),
        (_, Some(room_id)) => Some(Signal::Room {
            room_id: room_id.to_string(),
        }),
        (_, None) => None,
    };
    if let Some(signal) = signal {
        notify(tx, &signal).await?;
    }
    Ok(result)
}

/// TS `markChatRead(ctx, input)`.
pub async fn mark_read(pool: &PgPool, session: &Actor, input: &Value) -> Result<Value, ApiProblem> {
    let receipt = ReadReceipt::parse(input)?;
    let mut tx = begin(pool).await?;
    let result = mark_read_in(&mut tx, session, &receipt).await;
    finish(tx, result).await
}

async fn mark_read_in(
    tx: &mut Tx,
    session: &Actor,
    receipt: &ReadReceipt,
) -> Result<Value, ApiProblem> {
    let a = account(tx, session, RowLock::Share).await?;
    let room = membership(tx, a.employee_id, &receipt.room_id, false).await?;
    // through는 검사에서 2147483647 이하다.
    let through = i32::try_from(receipt.through).unwrap_or(i32::MAX);
    let next = through.min(room.last_seq);
    let advanced =
        sqlx::query_file_scalar!("src/chat/sql/read_update.sql", next, room.id, a.employee_id)
            .fetch_all(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
    if !advanced.is_empty() {
        notify(
            tx,
            &Signal::Read {
                room_id: Some(receipt.room_id.clone()),
                employee_id: a.employee_id.to_string(),
            },
        )
        .await?;
    }
    serde_json::to_value(ReadReply { ok: true }).map_err(|_| ApiProblem::internal())
}

/// TS `liveRecipients(roomId, online)`: 접속 중인 직원 중 그 방 참여자.
pub(crate) async fn live_recipients(
    pool: &PgPool,
    room_id: &str,
    online: &[Uuid],
) -> Result<HashSet<Uuid>, ApiProblem> {
    if online.is_empty() {
        return Ok(HashSet::new());
    }
    let room_id = uuid_of(room_id)?;
    let rows = sqlx::query_file_scalar!("src/chat/sql/recipients.sql", room_id, online)
        .fetch_all(pool)
        .await
        .map_err(|error| db_error(&error))?;
    Ok(rows.into_iter().collect())
}

struct MemberSeq {
    from_seq: i32,
    read_seq: i32,
}

struct Delivered {
    seq: i32,
    sender_id: Uuid,
    sender: String,
    body: String,
    sent_at: String,
    mentioned: bool,
}

/// TS `chatDelivery(ctx, event)`: 한 수신자에게 보낼 실시간 본문. 보낼 것이 없으면 `None`.
pub async fn delivery(
    pool: &PgPool,
    session: &Actor,
    signal: &Signal,
) -> Result<Option<Value>, ApiProblem> {
    let mut tx = begin(pool).await?;
    let result = delivery_in(&mut tx, session, signal).await;
    finish(tx, result).await
}

async fn delivery_in(
    tx: &mut Tx,
    session: &Actor,
    signal: &Signal,
) -> Result<Option<Value>, ApiProblem> {
    let a = account(tx, session, RowLock::Share).await?;
    let employee = a.employee_id.to_string();
    let room_id = match signal {
        Signal::Read { employee_id, .. } | Signal::Notifications { employee_id, .. }
            if *employee_id != employee =>
        {
            return Ok(None);
        }
        Signal::Read { room_id: None, .. } => return Ok(Some(json!({ "type": "rooms" }))),
        Signal::Retention => return Ok(Some(json!({ "type": "sync" }))),
        Signal::Read {
            room_id: Some(room_id),
            ..
        }
        | Signal::Notifications { room_id, .. }
        | Signal::Room { room_id }
        | Signal::Message { room_id, .. } => room_id,
    };
    let room_uuid = uuid_of(room_id)?;
    let settings = settings(tx).await?;
    let Some(room) = summaries(tx, a.employee_id, &settings, Some(room_uuid))
        .await?
        .into_iter()
        .next()
    else {
        return Ok(None);
    };
    if matches!(signal, Signal::Read { .. } | Signal::Notifications { .. }) {
        return Ok(Some(json!({ "type": "rooms", "room": room })));
    }
    let Some(member) = sqlx::query_file_as!(
        MemberSeq,
        "src/chat/sql/member_seq.sql",
        room_uuid,
        a.employee_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    else {
        return Ok(None);
    };
    let Signal::Message { seq, .. } = signal else {
        return Ok(Some(
            json!({ "type": "room", "roomId": room_id, "room": room }),
        ));
    };
    if *seq < i64::from(member.from_seq) {
        return Ok(None);
    }
    // 메시지 번호는 int4 열이다. 범위 밖 값은 TS(Postgres 22003 오류)처럼 오류다.
    let seq = int4(*seq)?;
    let message = sqlx::query_file_as!(
        Delivered,
        "src/chat/sql/delivery_message.sql",
        room_uuid,
        seq,
        a.employee_id,
        settings.days,
        settings.expired
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(message.map(|message| {
        let notify = message.sender_id != a.employee_id
            && message.seq > member.read_seq
            && (room.notification_mode == "all"
                || (room.notification_mode == "mentions" && message.mentioned));
        json!({
            "type": "message",
            "roomId": room_id,
            "message": {
                "seq": message.seq,
                "senderId": message.sender_id,
                "sender": message.sender,
                "body": message.body,
                "sentAt": message.sent_at,
                "mentioned": message.mentioned,
            },
            "room": room,
            "notify": notify,
        })
    }))
}

/// TS `pruneExpiredChat()`(chat/service.ts:569): 보관 경계 이전 메시지를 1000건까지 지우고 지운 수를 돌려준다.
/// 지운 것이 있으면 같은 트랜잭션에서 `{kind:"retention"}`을 알린다. Phase 9 worker가 60초(1000건이면 5초)마다 부른다.
pub async fn prune_expired(pool: &PgPool) -> Result<u64, ApiProblem> {
    let mut tx = begin(pool).await?;
    let result = prune_in(&mut tx).await;
    finish(tx, result).await
}

async fn prune_in(tx: &mut Tx) -> Result<u64, ApiProblem> {
    let settings = settings(tx).await?;
    if !settings.bounded() {
        return Ok(0);
    }
    let removed = sqlx::query_file!("src/chat/sql/prune.sql", settings.days, settings.expired)
        .execute(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?
        .rows_affected();
    if removed > 0 {
        notify(tx, &Signal::Retention).await?;
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::{bracketed_numbers, mention_starts};

    /// `/\[([A-Za-z0-9-]{1,20})\]/g` 첫 묶음(Node로 잰 값과 같다).
    #[test]
    fn bracketed_numbers_match_js_regex() {
        assert_eq!(bracketed_numbers("@a[E001] @b[E-2]"), ["E001", "E-2"]);
        assert_eq!(bracketed_numbers("[[abc]]"), ["abc"]);
        assert_eq!(
            bracketed_numbers(&format!("[{}]", "a".repeat(21))),
            Vec::<&str>::new()
        );
        assert_eq!(
            bracketed_numbers(&format!("[{}]", "a".repeat(20))),
            ["a".repeat(20)]
        );
        assert_eq!(bracketed_numbers("[]x[가]y[a_b][ok]"), ["ok"]);
    }

    /// `/(?<![\p{L}\p{N}_@])@/gu`: 앞 문자가 글자, 숫자, 밑줄, @이면 멘션 시작이 아니다.
    #[test]
    fn mention_starts_follow_lookbehind() {
        assert_eq!(mention_starts("@a"), [0]);
        assert_eq!(mention_starts("mail@a"), Vec::<usize>::new());
        assert_eq!(mention_starts("가@a 1@b _@c @@d"), [14]);
        assert_eq!(mention_starts(" @a.@b"), [1, 4]);
        // 결합 부호(Mn)는 \p{L}이 아니다.
        assert_eq!(mention_starts("e\u{301}@a"), [3]);
    }
}
