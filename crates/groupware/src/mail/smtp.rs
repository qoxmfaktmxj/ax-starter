//! SMTP 보내기. TS `packages/server/mail/service.ts:120-154`(nodemailer)와 같은 머리글과 결과 분류.

use std::{error::Error as _, io, time::Duration};

use ax_kernel::validate::is_email;
use lettre::{
    Address, AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
    address::Envelope,
    message::{Mailbox, header::ContentType},
    transport::smtp::{
        authentication::Credentials,
        client::{Certificate, Tls, TlsParameters},
    },
};
use uuid::Uuid;

use super::{
    account::{self, MailAccount},
    dto::{Compose, Delivery},
};

/// nodemailer `connectionTimeout: 8000`. lettre(async)는 이 한도를 TCP 연결에만 쓴다.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
/// nodemailer `greetingTimeout: 8000`, `socketTimeout: 20000`. lettre(async)는 인사말과 명령 응답에
/// 한도가 없으므로 연결 뒤 대화 전체를 이 한도로 묶는다. 넘으면 서버가 받았는지 알 수 없다(unknown).
const SMTP_TIMEOUT: Duration = Duration::from_secs(20);

/// SMTP 결과. TS 분류(service.ts:148-153): 응답 코드 400 이상 또는 EAUTH, EDNS, ECONNREFUSED,
/// EENVELOPE는 `failed`, 서버가 받았을 수도 있는 그 밖의 오류는 `unknown`이다.
pub(super) async fn send(account: &MailAccount, id: Uuid, data: &Compose) -> Delivery {
    deliver(account, id, data, SMTP_TIMEOUT).await
}

async fn deliver(account: &MailAccount, id: Uuid, data: &Compose, limit: Duration) -> Delivery {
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
    // TLS 설정(추가 CA 포함)을 만들지 못하면 연결 전이라 보내지 않았다.
    let Ok(transport) = transport(account) else {
        return Delivery::Failed;
    };
    match tokio::time::timeout(limit, transport.send(message)).await {
        Ok(Ok(_)) => Delivery::Accepted,
        Ok(Err(error)) => classify(&error),
        Err(_) => Delivery::Unknown,
    }
}

/// `from`, `to`, `subject`, `text`, `inReplyTo`, `references`, `messageId: <{id}@{주소 도메인}>`.
fn message(account: &MailAccount, id: Uuid, data: &Compose) -> Result<Message, ()> {
    // JS `address.split("@")[1]`: 첫 @ 뒤 다음 @ 앞까지.
    let domain = account.address.split('@').nth(1).unwrap_or("undefined");
    let from = mailbox(&account.address)?;
    let to = mailbox(&data.recipient)?;
    // 봉투를 직접 준다. 주지 않으면 lettre가 To 머리글을 다시 읽으며 자기 규칙으로 검사한다.
    let envelope = Envelope::new(Some(from.email.clone()), vec![to.email.clone()]).map_err(drop)?;
    let mut builder = Message::builder()
        .from(from)
        .to(to)
        .envelope(envelope)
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

/// nodemailer는 주소를 다시 검사하지 않고 그대로 봉투(MAIL FROM, RCPT TO)와 머리글에 쓴다.
/// lettre의 `Address` 검사는 Zod `z.email()`보다 좁다(`a@c-.de`, 64자 넘는 local part, 63자 넘는 label을
/// 거절한다). 그래서 Zod 규칙(`is_email`: ASCII atext와 점, @ 하나)을 통과한 주소만 검사 없이 만든다.
/// 남은 차이: lettre는 메시지를 만들 때 From 머리글을 다시 읽어 검사한다. 보내는 주소(시험 사서함 또는
/// `AX_MAIL_CONFIG_FILE`)가 lettre 규칙 밖이면 메시지를 만들지 못해 failed다. 받는 주소는 봉투를 직접 주므로 영향이 없다.
fn mailbox(address: &str) -> Result<Mailbox, ()> {
    if !is_email(address) {
        return Err(());
    }
    let (user, domain) = address.split_once('@').ok_or(())?;
    Ok(Mailbox::new(None, Address::new_dangerous(user, domain)))
}

/// 시험 사서함은 TLS를 쓰지 않는다(`ignoreTLS`). 그 밖은 `secure`면 처음부터 TLS, 아니면 STARTTLS 필수
/// (`requireTLS: !fixture && !secure`).
fn transport(account: &MailAccount) -> Result<AsyncSmtpTransport<Tokio1Executor>, ()> {
    let host = account.smtp.host.clone();
    let tls = if account.fixture {
        Tls::None
    } else {
        let parameters = tls_parameters(account)?;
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
            .timeout(Some(CONNECT_TIMEOUT))
            .build(),
    )
}

/// 기본 루트(webpki)에 `AX_EXTRA_CA_FILE` CA를 더한다.
fn tls_parameters(account: &MailAccount) -> Result<TlsParameters, ()> {
    let mut builder = TlsParameters::builder(account.smtp.host.clone());
    for certificate in account::extra_roots(account.extra_ca.as_deref())? {
        builder = builder
            .add_root_certificate(Certificate::from_der(certificate.to_vec()).map_err(drop)?);
    }
    builder.build().map_err(drop)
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

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::mail::account::Endpoint;

    pub(super) fn account(host: &str, port: u16) -> MailAccount {
        let endpoint = Endpoint {
            host: host.to_owned(),
            port,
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

    pub(super) fn compose(recipient: &str) -> Compose {
        Compose {
            request_id: Uuid::nil().to_string(),
            recipient: recipient.to_owned(),
            subject: "제목".to_owned(),
            body: "본문".to_owned(),
            in_reply_to: None,
        }
    }

    /// Zod `z.email()`가 받는 주소는 모두 메시지로 만들 수 있어야 한다(봉투 오류로 failed가 되면 안 된다).
    /// 기대값은 Node 24, Zod 4.6.6으로 잰 값이다(`output/task-3.5/email-vectors.ts`, 모두 true).
    #[test]
    fn every_address_zod_accepts_builds_a_message() {
        let mut vectors: Vec<String> = [
            "a.b@c.de",
            "a'b@c.de",
            "'a@c.de",
            "a+b@c-d.e.fg",
            "A_B@X.COM",
            "a@c-.de",
            "a-@c.de",
            "_@c.de",
            "a@1c.de",
            "a@C.DE",
            "a.b.c@d.e.f.gh",
            "a.'b@c.de",
            "a@xn--c.de",
            "a'.b@c.de",
            "partner@partner.example.test",
            "a@b--c.de",
            "a@1.2.3.de",
            "a@c-.d-.ef",
            "-@c.de",
            "+@c.de",
            "'-@c.de",
            "a@c.museum",
        ]
        .map(str::to_owned)
        .to_vec();
        vectors.extend([
            format!("{}@c.de", "x".repeat(64)),
            format!("{}@c.de", "x".repeat(65)),
            format!("{}@c.de", "x".repeat(200)),
            format!("a@{}.de", "b".repeat(63)),
            format!("a@{}.de", "b".repeat(64)),
            format!("a@{}.de", "b".repeat(240)),
            format!("a@{}.de", vec!["b"; 40].join(".")),
            format!("a@c.{}", "d".repeat(70)),
        ]);
        let account = account("127.0.0.1", 1);
        let rejected: Vec<&String> = vectors
            .iter()
            .filter(|recipient| {
                assert!(is_email(recipient), "{recipient}");
                message(&account, Uuid::nil(), &compose(recipient)).is_err()
            })
            .collect();
        assert!(rejected.is_empty(), "{rejected:?}");
        // 봉투와 To 머리글은 받은 주소 그대로다(nodemailer처럼).
        let built = message(&account, Uuid::nil(), &compose("a@c-.de")).unwrap();
        let to: Vec<String> = built
            .envelope()
            .to()
            .iter()
            .map(ToString::to_string)
            .collect();
        assert_eq!(to, ["a@c-.de"]);
        assert!(String::from_utf8_lossy(&built.formatted()).contains("To: a@c-.de\r\n"));
    }

    #[test]
    fn smtp_tls_parameters_load_the_extra_ca() {
        let mut account = account("smtp.example.test", 465);
        account.fixture = false;
        account.smtp.secure = true;
        assert!(tls_parameters(&account).is_ok());
        account.extra_ca = Some(crate::mail::account::tests::test_ca_file());
        assert!(tls_parameters(&account).is_ok());
        account.extra_ca = Some(crate::mail::account::tests::ca_file("not a certificate"));
        assert!(tls_parameters(&account).is_err());
    }

    /// 닫힌 포트(ECONNREFUSED)는 연결 전이라 failed다(brief 분류).
    #[tokio::test]
    async fn connection_refused_is_failed() {
        let port = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        let account = account("127.0.0.1", port);
        assert_eq!(
            send(&account, Uuid::nil(), &compose("a@c.de")).await,
            Delivery::Failed
        );
    }

    /// 연결은 되었지만 인사말이 오지 않으면 서버 상태를 알 수 없다(unknown). 운영 한도는 20초다.
    #[tokio::test]
    async fn silent_server_times_out_as_unknown() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hold = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(10)).await;
            drop(socket);
        });
        let account = account("127.0.0.1", port);
        let started = std::time::Instant::now();
        let state = deliver(
            &account,
            Uuid::nil(),
            &compose("a@c.de"),
            Duration::from_millis(300),
        )
        .await;
        let elapsed = started.elapsed();
        hold.abort();
        assert_eq!(state, Delivery::Unknown);
        assert!(elapsed < Duration::from_secs(5), "{elapsed:?}");
    }

    /// CA 파일을 읽지 못하면 연결 전이므로 보내지 않았다(failed).
    #[tokio::test]
    async fn unreadable_extra_ca_fails_before_connecting() {
        let mut account = account("127.0.0.1", 9);
        account.fixture = false;
        account.smtp.secure = true;
        account.extra_ca = Some(crate::mail::account::tests::ca_file("not a certificate"));
        assert_eq!(
            send(&account, Uuid::nil(), &compose("a@c.de")).await,
            Delivery::Failed
        );
    }

    /// 남은 차이: lettre 규칙 밖의 보내는 주소는 메시지를 만들지 못한다(failed). 받는 주소와 달리 운영 설정 값이다.
    #[test]
    fn sender_outside_lettre_rules_cannot_build() {
        let mut account = account("127.0.0.1", 1);
        account.address = "hr@c-.de".to_owned();
        assert!(message(&account, Uuid::nil(), &compose("a@c.de")).is_err());
    }
}
