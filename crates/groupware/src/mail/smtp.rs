//! SMTP 보내기. TS `packages/server/mail/service.ts:120-154`(nodemailer)와 같은 머리글과 결과 분류.

use std::{error::Error as _, io, time::Duration};

use lettre::{
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
    message::{Mailbox, header::ContentType},
    transport::smtp::{
        authentication::Credentials,
        client::{Tls, TlsParameters},
    },
};
use uuid::Uuid;

use super::{account::MailAccount, dto::Compose, dto::Delivery};

/// nodemailer `socketTimeout: 20000`. lettre는 연결과 명령에 같은 한도를 쓴다.
const SMTP_TIMEOUT: Duration = Duration::from_secs(20);

/// SMTP 결과. TS 분류(service.ts:148-153): 응답 코드 400 이상 또는 EAUTH, EDNS, ECONNREFUSED,
/// EENVELOPE는 `failed`, 서버가 받았을 수도 있는 그 밖의 오류는 `unknown`이다.
pub(super) async fn send(account: &MailAccount, id: Uuid, data: &Compose) -> Delivery {
    let Ok(message) = message(account, id, data) else {
        // 주소를 봉투로 만들지 못했다(nodemailer EENVELOPE).
        return Delivery::Failed;
    };
    // nodemailer는 연결 전에 이름을 풀고 실패하면 EDNS다.
    if tokio::net::lookup_host((account.smtp.host.as_str(), account.smtp.port))
        .await
        .is_err()
    {
        return Delivery::Failed;
    }
    let Ok(transport) = transport(account) else {
        return Delivery::Unknown;
    };
    match transport.send(message).await {
        Ok(_) => Delivery::Accepted,
        Err(error) => classify(&error),
    }
}

/// `from`, `to`, `subject`, `text`, `inReplyTo`, `references`, `messageId: <{id}@{주소 도메인}>`.
fn message(account: &MailAccount, id: Uuid, data: &Compose) -> Result<Message, ()> {
    // JS `address.split("@")[1]`: 첫 @ 뒤 다음 @ 앞까지.
    let domain = account.address.split('@').nth(1).unwrap_or("undefined");
    let from: Mailbox = account.address.parse().map_err(drop)?;
    let to: Mailbox = data.recipient.parse().map_err(drop)?;
    let mut builder = Message::builder()
        .from(from)
        .to(to)
        .subject(data.subject.clone())
        .message_id(Some(format!("<{id}@{domain}>")));
    if let Some(in_reply_to) = &data.in_reply_to {
        builder = builder
            .in_reply_to(in_reply_to.clone())
            .references(in_reply_to.clone());
    }
    builder
        .header(ContentType::TEXT_PLAIN)
        .body(data.body.clone())
        .map_err(drop)
}

/// 시험 사서함은 TLS를 쓰지 않는다(`ignoreTLS`). 그 밖은 `secure`면 처음부터 TLS, 아니면 STARTTLS 필수
/// (`requireTLS: !fixture && !secure`).
fn transport(account: &MailAccount) -> Result<AsyncSmtpTransport<Tokio1Executor>, ()> {
    let host = account.smtp.host.clone();
    let tls = if account.fixture {
        Tls::None
    } else {
        let parameters = TlsParameters::new(host.clone()).map_err(drop)?;
        if account.smtp.secure {
            Tls::Wrapper(parameters)
        } else {
            Tls::Required(parameters)
        }
    };
    Ok(
        AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(host)
            .port(account.smtp.port)
            .tls(tls)
            .credentials(Credentials::new(account.user.clone(), account.pass.clone()))
            .timeout(Some(SMTP_TIMEOUT))
            .build(),
    )
}

/// lettre 오류를 TS 분류로 바꾼다.
/// - 4xx, 5xx 응답(인증 거절 포함): failed.
/// - 연결 거절(ECONNREFUSED): failed.
/// - 메시지를 보내기 전 클라이언트 판단(맞는 인증 방식 없음 EAUTH, 받는 사람 없음 EENVELOPE 등): failed.
/// - 시간 초과, 끊김, 응답 해석 실패, TLS 오류: 서버가 받았을 수도 있으므로 unknown.
fn classify(error: &lettre::transport::smtp::Error) -> Delivery {
    if error.is_transient() || error.is_permanent() || error.is_client() {
        return Delivery::Failed;
    }
    let mut source = error.source();
    while let Some(cause) = source {
        if cause
            .downcast_ref::<io::Error>()
            .is_some_and(|io| io.kind() == io::ErrorKind::ConnectionRefused)
        {
            return Delivery::Failed;
        }
        source = cause.source();
    }
    Delivery::Unknown
}
