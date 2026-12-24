//! 받은편지함. TS `packages/server/mail/imap.ts`(imapflow, mailparser).
//! IMAP 연결, 명령, 메시지 해석 오류는 모두 503 MAIL_UNAVAILABLE이다. 404와 413만 그대로 돌려준다.

use std::{
    future::Future,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};

use async_imap::{Client, Session, imap_proto::Address, types::Fetch, types::Flag};
use ax_kernel::{ApiProblem, time::js_iso_string};
use axum::http::StatusCode;
use futures_util::StreamExt;
use mail_parser::{HeaderForm, HeaderName, MessageParser};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpStream,
};
use tokio_rustls::{
    TlsConnector,
    client::TlsStream,
    rustls::{
        ClientConfig, RootCertStore,
        crypto::{CryptoProvider, ring},
        pki_types::ServerName,
    },
};

use super::{
    account::{self, MailAccount},
    dto::{MailDetail, MailPage, MailRow, inbox_key, is_js_space},
};

/// imapflow `connectionTimeout`, `greetingTimeout`.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
/// imapflow `socketTimeout`.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const PAGE_SIZE: i64 = 25;
const MAX_SIZE: u32 = 10 * 1024 * 1024;

/// 평문 또는 TLS 연결.
#[derive(Debug)]
enum Io {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl AsyncRead for Io {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(stream) => Pin::new(stream).poll_read(cx, buf),
            Self::Tls(stream) => Pin::new(stream.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for Io {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Self::Plain(stream) => Pin::new(stream).poll_write(cx, buf),
            Self::Tls(stream) => Pin::new(stream.as_mut()).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(stream) => Pin::new(stream).poll_flush(cx),
            Self::Tls(stream) => Pin::new(stream.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(stream) => Pin::new(stream).poll_shutdown(cx),
            Self::Tls(stream) => Pin::new(stream.as_mut()).poll_shutdown(cx),
        }
    }
}

/// IMAP 처리 실패. `Problem`은 그대로 응답하고 `Unavailable`은 503이 된다.
enum Failure {
    Problem(ApiProblem),
    Unavailable,
}

impl From<ApiProblem> for Failure {
    fn from(problem: ApiProblem) -> Self {
        Self::Problem(problem)
    }
}

fn unavailable() -> ApiProblem {
    ApiProblem::new(
        StatusCode::SERVICE_UNAVAILABLE,
        "MAIL_UNAVAILABLE",
        "받은편지함에 연결하지 못했습니다. 다시 조회하세요.",
    )
}

fn missing() -> ApiProblem {
    ApiProblem::not_found("메일이 이동되었거나 삭제되었습니다. 목록을 다시 조회하세요.")
}

/// 한도 안에 끝나지 않거나 실패한 IMAP 단계는 503이다.
async fn step<T, E>(
    limit: Duration,
    future: impl Future<Output = Result<T, E>>,
) -> Result<T, Failure>
where
    E: std::fmt::Display,
{
    match tokio::time::timeout(limit, future).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => {
            tracing::warn!(%error, "imap step failed");
            Err(Failure::Unavailable)
        }
        Err(_) => {
            tracing::warn!("imap step timed out");
            Err(Failure::Unavailable)
        }
    }
}

/// webpki 루트에 `AX_EXTRA_CA_FILE` CA를 더한다(Node `NODE_EXTRA_CA_CERTS`처럼 기본 루트에 추가).
fn roots(extra_ca: Option<&std::path::Path>) -> Result<RootCertStore, Failure> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    for certificate in account::extra_roots(extra_ca).map_err(|()| Failure::Unavailable)? {
        roots.add(certificate).map_err(|error| {
            tracing::error!(%error, "AX_EXTRA_CA_FILE certificate rejected");
            Failure::Unavailable
        })?;
    }
    Ok(roots)
}

async fn tls(account: &MailAccount, stream: TcpStream) -> Result<Io, Failure> {
    let host = account.imap.host.as_str();
    let roots = roots(account.extra_ca.as_deref())?;
    // lettre(rustls-tls)와 같은 ring 공급자. 0.23.48부터 양자 내성 키 교환이 없다는 이유로 deprecated다.
    #[allow(deprecated)]
    let provider = CryptoProvider::get_default()
        .cloned()
        .unwrap_or_else(|| Arc::new(ring::default_provider()));
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| Failure::Unavailable)?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let name = ServerName::try_from(host.to_owned()).map_err(|_| Failure::Unavailable)?;
    let stream = step(
        CONNECT_TIMEOUT,
        TlsConnector::from(Arc::new(config)).connect(name, stream),
    )
    .await?;
    Ok(Io::Tls(Box::new(stream)))
}

/// imapflow `connect()`: 시험 사서함은 평문, `secure`는 처음부터 TLS, 그 밖은 STARTTLS 필수.
async fn connect(account: &MailAccount) -> Result<Session<Io>, Failure> {
    let endpoint = &account.imap;
    let tcp = step(
        CONNECT_TIMEOUT,
        TcpStream::connect((endpoint.host.as_str(), endpoint.port)),
    )
    .await?;
    let io = if endpoint.secure && !account.fixture {
        tls(account, tcp).await?
    } else {
        Io::Plain(tcp)
    };
    let mut client = Client::new(io);
    let greeting = step(CONNECT_TIMEOUT, client.read_response()).await?;
    if greeting.is_none() {
        return Err(Failure::Unavailable);
    }
    if !account.fixture && !endpoint.secure {
        step(
            COMMAND_TIMEOUT,
            client.run_command_and_check_ok("STARTTLS", None),
        )
        .await?;
        let Io::Plain(tcp) = client.into_inner() else {
            return Err(Failure::Unavailable);
        };
        client = Client::new(tls(account, tcp).await?);
    }
    let login = async {
        client
            .login(&account.user, &account.pass)
            .await
            .map_err(|(error, _)| error)
    };
    step(COMMAND_TIMEOUT, login).await
}

/// imapflow `fetchAll`/`fetchOne` 결과를 모은다.
async fn collect<S>(stream: S) -> Result<Vec<Fetch>, Failure>
where
    S: futures_util::Stream<Item = async_imap::error::Result<Fetch>>,
{
    let stream = std::pin::pin!(stream);
    let items: Vec<_> = step(COMMAND_TIMEOUT, async {
        Ok::<_, async_imap::error::Error>(stream.collect::<Vec<_>>().await)
    })
    .await?;
    items
        .into_iter()
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| {
            tracing::warn!(%error, "imap fetch failed");
            Failure::Unavailable
        })
}

fn text(bytes: Option<&[u8]>) -> String {
    bytes
        .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
        .unwrap_or_default()
}

/// libmime `decodeWords`: RFC 2047 encoded word를 푼다.
fn decode_words(raw: &str) -> String {
    HeaderForm::Text
        .parse(raw.as_bytes())
        .value()
        .as_text()
        .map_or_else(|| raw.to_owned(), str::to_owned)
}

/// imapflow `processAddresses`: host가 없으면 주소는 빈 문자열이다. 이름과 주소가 모두 없는 항목은 버린다.
fn addresses(list: Option<&Vec<Address<'_>>>) -> Vec<String> {
    list.into_iter()
        .flatten()
        .filter_map(|address| {
            let name = decode_words(&text(address.name.as_deref()));
            let mailbox = text(address.mailbox.as_deref());
            let host = text(address.host.as_deref());
            let address = if host.is_empty() {
                String::new()
            } else {
                format!("{mailbox}@{host}")
            };
            let named = !name.is_empty() || (host.is_empty() && !mailbox.is_empty());
            (named || !address.is_empty()).then_some(address)
        })
        .collect()
}

/// TS `row(message, box)`.
fn row(fetch: &Fetch, validity: u32) -> MailRow {
    let envelope = fetch.envelope();
    let subject = envelope
        .and_then(|envelope| envelope.subject.as_deref())
        .map(|subject| decode_words(&text(Some(subject))))
        .filter(|subject| !subject.is_empty())
        .unwrap_or_else(|| "(제목 없음)".to_owned());
    let address = addresses(envelope.and_then(|envelope| envelope.from.as_ref()))
        .into_iter()
        .next()
        .unwrap_or_default();
    let date = fetch
        .internal_date()
        .map_or(0, |date| date.timestamp_millis());
    MailRow {
        id: format!("{validity}:{}", fetch.uid.unwrap_or_default()),
        address,
        subject,
        date: js_iso_string(date).unwrap_or_default(),
        unread: Some(!fetch.flags().any(|flag| flag == Flag::Seen)),
        state: None,
    }
}

/// `box.uidValidity`. imapflow는 값이 없으면 `toString()`에서 실패한다(503).
fn validity(mailbox: &async_imap::types::Mailbox) -> Result<u32, Failure> {
    mailbox.uid_validity.ok_or(Failure::Unavailable)
}

fn finish<T>(result: Result<T, Failure>) -> Result<T, ApiProblem> {
    result.map_err(|failure| match failure {
        Failure::Problem(problem) => problem,
        Failure::Unavailable => unavailable(),
    })
}

/// TS `inbox(account, page)`: 쪽마다 최신 25건(순번 범위)을 새 메일부터.
pub(super) async fn inbox(account: &MailAccount, page: i64) -> Result<MailPage, ApiProblem> {
    finish(
        async {
            let mut session = connect(account).await?;
            let mailbox = step(COMMAND_TIMEOUT, session.select("INBOX")).await?;
            let end = i64::from(mailbox.exists) - (page - 1) * PAGE_SIZE;
            let start = (end - PAGE_SIZE + 1).max(1);
            let mut messages = if end > 0 {
                let stream = step(
                    COMMAND_TIMEOUT,
                    session.fetch(
                        format!("{start}:{end}"),
                        "(UID ENVELOPE FLAGS INTERNALDATE)",
                    ),
                )
                .await?;
                collect(stream).await?
            } else {
                Vec::new()
            };
            // 요청하지 않은 FETCH(다른 세션의 플래그 변경 등)에는 제목이 없다. 목록 행이 되지 않게 뺀다.
            messages.retain(|fetch| fetch.uid.is_some() && fetch.envelope().is_some());
            messages.sort_by_key(|fetch| std::cmp::Reverse(fetch.message));
            let rows = if messages.is_empty() {
                Vec::new()
            } else {
                let validity = validity(&mailbox)?;
                messages.iter().map(|fetch| row(fetch, validity)).collect()
            };
            Ok(MailPage {
                address: account.address.clone(),
                rows,
                has_next: start > 1,
            })
        }
        .await,
    )
}

/// TS `openInbox(account, id)`. 키 형식(422)은 연결 전에 본다.
pub(super) async fn open(account: &MailAccount, id: &str) -> Result<MailDetail, ApiProblem> {
    let (validity_text, uid) = inbox_key(id)?;
    // 응답에는 요청하지 않은 메일의 FETCH(다른 세션의 플래그 변경 등)가 섞일 수 있다. 요청한 UID만 쓴다.
    // u32를 넘는 UID는 어떤 메일과도 맞지 않는다(404).
    let wanted = uid.parse::<u32>().ok();
    finish(
        async {
            let mut session = connect(account).await?;
            let mailbox = step(COMMAND_TIMEOUT, session.select("INBOX")).await?;
            let validity = validity(&mailbox)?;
            if validity.to_string() != validity_text {
                return Err(missing().into());
            }
            let stream = step(
                COMMAND_TIMEOUT,
                session.uid_fetch(uid, "(UID ENVELOPE INTERNALDATE FLAGS RFC822.SIZE)"),
            )
            .await?;
            let Some(message) = collect(stream)
                .await?
                .into_iter()
                .find(|fetch| fetch.uid.is_some() && fetch.uid == wanted)
            else {
                return Err(missing().into());
            };
            // 첨부까지 내려받기 전에 크기로 막는다(imap.ts:106-112).
            if message.size.is_none_or(|size| size > MAX_SIZE) {
                return Err(ApiProblem::new(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "MAIL_TOO_LARGE",
                    "10 MiB를 넘는 메일은 연결한 메일 서비스에서 열어 주세요.",
                )
                .into());
            }
            let stream = step(COMMAND_TIMEOUT, session.uid_fetch(uid, "BODY.PEEK[]")).await?;
            let source = collect(stream)
                .await?
                .into_iter()
                .filter(|fetch| fetch.uid.is_some() && fetch.uid == wanted)
                .find_map(|fetch| fetch.body().map(<[u8]>::to_vec))
                .ok_or_else(missing)?;
            let parsed = MessageParser::new()
                .parse(&source)
                .ok_or(Failure::Unavailable)?;
            let stream = step(COMMAND_TIMEOUT, session.uid_store(uid, "+FLAGS (\\Seen)")).await?;
            collect(stream).await?;
            let envelope = message.envelope();
            let reply = addresses(envelope.and_then(|envelope| envelope.reply_to.as_ref()))
                .into_iter()
                .next()
                .filter(|address| !address.is_empty());
            let from = addresses(envelope.and_then(|envelope| envelope.from.as_ref()))
                .into_iter()
                .next();
            let body = body_text(&parsed);
            Ok(MailDetail {
                row: row(&message, validity),
                body: if body.is_empty() {
                    "(텍스트 본문 없음)".to_owned()
                } else {
                    body
                },
                reply_address: reply.or(from),
                message_id: message_id(&parsed),
            })
        }
        .await,
    )
}

/// mailparser `text`: 본문 텍스트 부분(HTML만 있으면 텍스트로 바꾼 것)을 줄바꿈으로 잇고 CRLF를 LF로 바꾼다.
fn body_text(message: &mail_parser::Message<'_>) -> String {
    message
        .text_bodies()
        .map(|part| part.replace("\r\n", "\n"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// mailparser `messageId`(접힌 줄을 펴고 앞뒤 공백을 뺀 뒤 꺾쇠를 채운다)가
/// `/^<[^<>\s]{1,498}>$/`에 맞을 때만 돌려준다(imap.ts:124-127).
fn message_id(message: &mail_parser::Message<'_>) -> Option<String> {
    let header = message.headers().get(HeaderName::MessageId)?;
    let raw = String::from_utf8_lossy(header.raw_value()).replace("\r\n", "");
    let trimmed = ax_kernel::validate::js_trim(&raw);
    if trimmed.is_empty() {
        return None;
    }
    let mut id = trimmed.to_owned();
    if !id.starts_with('<') {
        id.insert(0, '<');
    }
    if !id.ends_with('>') {
        id.push('>');
    }
    let inner = &id[1..id.len() - 1];
    let units = inner.encode_utf16().count();
    ((1..=498).contains(&units)
        && !inner
            .chars()
            .any(|c| c == '<' || c == '>' || is_js_space(c)))
    .then_some(id)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn parsed(raw: &str) -> mail_parser::Message<'_> {
        MessageParser::new().parse(raw.as_bytes()).unwrap()
    }

    #[test]
    fn message_id_follows_mailparser_and_the_route_pattern() {
        let id = |header: &str| message_id(&parsed(&format!("{header}Subject: x\r\n\r\nbody")));
        assert_eq!(id("Message-ID: <a@b>\r\n").as_deref(), Some("<a@b>"));
        assert_eq!(id("Message-ID:   a@b  \r\n").as_deref(), Some("<a@b>"));
        assert_eq!(id("Message-ID: <a@b\r\n").as_deref(), Some("<a@b>"));
        assert_eq!(id("Message-ID:\r\n <a@b>\r\n").as_deref(), Some("<a@b>"));
        assert_eq!(id("Message-ID: <a b>\r\n"), None);
        assert_eq!(id("Message-ID:  \r\n"), None);
        assert_eq!(id(""), None);
        let long = "a".repeat(498);
        assert_eq!(
            id(&format!("Message-ID: <{long}>\r\n")),
            Some(format!("<{long}>"))
        );
        assert_eq!(id(&format!("Message-ID: <{long}a>\r\n")), None);
    }

    #[test]
    fn body_text_joins_text_parts_with_lf() {
        assert_eq!(
            body_text(&parsed("Subject: x\r\n\r\n첫 줄\r\n둘째 줄")),
            "첫 줄\n둘째 줄"
        );
        let encoded = "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n7ZmV7J24\r\n";
        assert_eq!(body_text(&parsed(encoded)), "확인");
    }

    /// 명령마다 정해 둔 응답을 보내는 IMAP 서버. UID FETCH 응답 앞에 다른 메일(UID 9)의 FETCH를 끼워 넣는다.
    async fn scripted_imap() -> u16 {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let (read, mut write) = socket.into_split();
            let mut lines = BufReader::new(read).lines();
            write.write_all(b"* OK ready\r\n").await.unwrap();
            let address = r#"(("A" NIL "a" "ex.test"))"#;
            let envelope = format!(
                r#"ENVELOPE ("Mon, 14 Dec 2026 10:00:00 +0000" "hello" {address} {address} {address} NIL NIL NIL NIL "<m@ex.test>")"#
            );
            let other = "Subject: other\r\n\r\nwrong body";
            let wanted = "Subject: hello\r\nMessage-ID: <m@ex.test>\r\n\r\nright body";
            while let Ok(Some(line)) = lines.next_line().await {
                let (tag, command) = line.split_once(' ').unwrap();
                let reply = if command.starts_with("LOGIN") {
                    String::new()
                } else if command.starts_with("SELECT") {
                    "* 5 EXISTS\r\n* OK [UIDVALIDITY 77] ok\r\n* FLAGS (\\Seen)\r\n".to_owned()
                } else if command.contains("RFC822.SIZE") {
                    format!(
                        "* 3 FETCH (UID 9 FLAGS (\\Seen))\r\n* 5 FETCH (UID 12 FLAGS () INTERNALDATE \"14-Dec-2026 10:00:00 +0000\" RFC822.SIZE {} {envelope})\r\n",
                        wanted.len()
                    )
                } else if command.contains("BODY.PEEK[]") {
                    format!(
                        "* 3 FETCH (UID 9 BODY[] {{{}}}\r\n{other})\r\n* 5 FETCH (UID 12 BODY[] {{{}}}\r\n{wanted})\r\n",
                        other.len(),
                        wanted.len()
                    )
                } else if command.contains("(UID ENVELOPE") {
                    format!(
                        "* 3 FETCH (FLAGS (\\Seen))\r\n* 4 FETCH (UID 11 FLAGS (\\Seen))\r\n* 5 FETCH (UID 12 FLAGS () INTERNALDATE \"14-Dec-2026 10:00:00 +0000\" {envelope})\r\n"
                    )
                } else if command.contains("STORE") {
                    "* 5 FETCH (UID 12 FLAGS (\\Seen))\r\n".to_owned()
                } else {
                    String::new()
                };
                write
                    .write_all(format!("{reply}{tag} OK done\r\n").as_bytes())
                    .await
                    .unwrap();
            }
        });
        port
    }

    async fn scripted_account() -> MailAccount {
        let endpoint = crate::mail::account::Endpoint {
            host: "127.0.0.1".to_owned(),
            port: scripted_imap().await,
            secure: false,
        };
        MailAccount {
            address: "hr-admin@ax.example.test".to_owned(),
            user: "hr-admin@ax.example.test".to_owned(),
            pass: "test-only".to_owned(),
            fixture: true,
            smtp: endpoint.clone(),
            imap: endpoint,
            extra_ca: None,
        }
    }

    /// 다른 세션이 읽음 표시를 바꾸면 목록 응답에 제목 없는 FETCH가 섞인다. 빈 행으로 보이지 않아야 한다.
    #[tokio::test]
    async fn inbox_ignores_unsolicited_flag_updates() {
        let page = inbox(&scripted_account().await, 1).await.unwrap();
        let ids: Vec<_> = page.rows.iter().map(|row| row.id.as_str()).collect();
        assert_eq!(ids, ["77:12"]);
    }

    /// UID FETCH 응답 중 요청한 UID의 것만 쓴다(다른 메일의 FETCH를 고르지 않는다).
    #[tokio::test]
    async fn open_uses_only_the_requested_uid() {
        let account = scripted_account().await;
        let detail = open(&account, "77:12").await.unwrap();
        assert_eq!(detail.row.id, "77:12");
        assert_eq!(detail.row.subject, "hello");
        assert_eq!(detail.row.address, "a@ex.test");
        assert_eq!(detail.body, "right body");
        assert_eq!(detail.message_id.as_deref(), Some("<m@ex.test>"));
    }

    #[test]
    fn imap_roots_add_the_extra_ca() {
        let base = roots(None).ok().unwrap().len();
        assert_eq!(base, webpki_roots::TLS_SERVER_ROOTS.len());
        let path = crate::mail::account::tests::test_ca_file();
        assert_eq!(roots(Some(&path)).ok().unwrap().len(), base + 1);
        let bad = crate::mail::account::tests::ca_file("not a certificate");
        assert!(roots(Some(&bad)).is_err());
    }

    #[test]
    fn decode_words_reads_rfc2047() {
        assert_eq!(decode_words("=?UTF-8?B?7ZqM7Iug?="), "회신");
        assert_eq!(decode_words("plain subject"), "plain subject");
    }
}
