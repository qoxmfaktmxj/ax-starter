//! 요청 검사와 응답 모양. TS `packages/contracts/mail.ts`(`mailCompose`, `mailboxQuery`, `inboxKey`,
//! `MailRow`, `MailDetail`, `MailPage`)와 `apps/web/app/api/mail/open/route.ts`의 `strictObject`(Zod 4.6).
//! 문자열 길이는 Zod 4.6처럼 코드 포인트 단위다(`z.string().max()`가 UTF-16 단위가 넘으면 코드 포인트로 다시 센다).

use ax_kernel::{
    ApiProblem,
    validate::{Fields, expect_object, js_number, js_trim, validation_problem},
};
use serde::Serialize;
use serde_json::{Map, Value};
use utoipa::ToSchema;

/// `z.email()`(Zod 4.6.6 `regexes.email`):
/// `^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$`.
pub(super) fn is_email(value: &str) -> bool {
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    let local_char = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '\'' | '+' | '-');
    let local_ok = local
        .split('.')
        .all(|atom| !atom.is_empty() && atom.chars().all(local_char))
        && local.chars().last().is_some_and(|c| c != '\'');
    let labels: Vec<&str> = domain.split('.').collect();
    let Some((tld, hosts)) = labels.split_last() else {
        return false;
    };
    let domain_ok = !hosts.is_empty()
        && hosts.iter().all(|label| {
            label
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric())
                && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        })
        && tld.len() >= 2
        && tld.chars().all(|c| c.is_ascii_alphabetic());
    local_ok && domain_ok
}

/// JS 정규식 `\s`(ECMAScript WhiteSpace와 LineTerminator).
pub(super) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

fn length(text: &str) -> usize {
    text.chars().count()
}

fn too_big(max: usize) -> String {
    format!("Too big: expected string to have <={max} characters")
}

fn pattern(source: &str) -> String {
    format!("Invalid string: must match pattern {source}")
}

const SUBJECT_PATTERN: &str = r"/^[^\r\n]+$/";
const MESSAGE_ID_PATTERN: &str = r"/^<[^<>\s]+>$/";
const INBOX_KEY_PATTERN: &str = r"/^[1-9]\d{0,19}:[1-9]\d{0,9}$/";

// `mailCompose.parse` 결과. 키 순서는 Zod shape 순서다.
// OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = MailCompose)]
pub(super) struct Compose {
    // 원문 문자열. sent_mail.request_id(uuid)에 그대로 넘긴다.
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Email, max_length = 254)]
    pub recipient: String,
    #[schema(min_length = 1, max_length = 200)]
    pub subject: String,
    #[schema(max_length = 50000)]
    pub body: String,
    #[schema(max_length = 500, pattern = r"^<[^<>\s]+>$")]
    pub in_reply_to: Option<String>,
}

impl Compose {
    /// `mailCompose.parse(input)`(mail/service.ts:84). 실패하면 Zod 오류와 같은 422다.
    pub(super) fn parse(input: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(input)?;
        let mut f = Fields::new(object);
        let request_id = f.uuid("requestId");
        let recipient = f.string("recipient").and_then(|value| {
            let mut ok = true;
            if !is_email(value) {
                f.fail("recipient", "Invalid email address");
                ok = false;
            }
            if length(value) > 254 {
                f.fail("recipient", too_big(254));
                ok = false;
            }
            ok.then(|| value.to_owned())
        });
        let subject = f.string("subject").and_then(|value| {
            let value = js_trim(value);
            let mut ok = true;
            if length(value) < 1 {
                f.fail(
                    "subject",
                    "Too small: expected string to have >=1 characters",
                );
                ok = false;
            }
            if length(value) > 200 {
                f.fail("subject", too_big(200));
                ok = false;
            }
            if value.is_empty() || value.contains(['\r', '\n']) {
                f.fail("subject", pattern(SUBJECT_PATTERN));
                ok = false;
            }
            ok.then(|| value.to_owned())
        });
        let body = f.string("body").and_then(|value| {
            let mut ok = true;
            if length(value) > 50000 {
                f.fail("body", too_big(50000));
                ok = false;
            }
            if js_trim(value).is_empty() {
                f.fail("body", "Invalid input");
                ok = false;
            }
            ok.then(|| value.to_owned())
        });
        let in_reply_to = match object.get("inReplyTo") {
            None | Some(Value::Null) => Some(None),
            Some(_) => f.string("inReplyTo").and_then(|value| {
                let mut ok = true;
                if length(value) > 500 {
                    f.fail("inReplyTo", too_big(500));
                    ok = false;
                }
                if !is_message_id(value) {
                    f.fail("inReplyTo", pattern(MESSAGE_ID_PATTERN));
                    ok = false;
                }
                ok.then(|| Some(value.to_owned()))
            }),
        };
        f.strict(&["requestId", "recipient", "subject", "body", "inReplyTo"]);
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                recipient: recipient?,
                subject: subject?,
                body: body?,
                in_reply_to: in_reply_to?,
            })
        })
    }
}

/// `/^<[^<>\s]+>$/`. JS 정규식은 UTF-16 단위로 맞추지만 이 문자 집합에서는 코드 포인트와 결과가 같다.
fn is_message_id(value: &str) -> bool {
    value
        .strip_prefix('<')
        .and_then(|rest| rest.strip_suffix('>'))
        .is_some_and(|inner| {
            !inner.is_empty()
                && !inner
                    .chars()
                    .any(|c| c == '<' || c == '>' || is_js_space(c))
        })
}

/// 편지함(`z.enum(["inbox", "sent"])`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum MailBox {
    Inbox,
    Sent,
}

fn mailbox(value: &str) -> MailBox {
    if value == "sent" {
        MailBox::Sent
    } else {
        MailBox::Inbox
    }
}

/// `mailboxQuery.parse(Object.fromEntries(searchParams))`(route.ts:13-15).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct ListQuery {
    pub mailbox: MailBox,
    pub page: i64,
}

impl ListQuery {
    /// 같은 키가 여러 번이면 `Object.fromEntries`처럼 마지막 값이다. 정의 밖 키는 버린다.
    pub(super) fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let mut object = Map::new();
        for (key, value) in form_urlencoded::parse(query.unwrap_or_default().as_bytes()) {
            object.insert(key.into_owned(), Value::from(value.into_owned()));
        }
        let mut f = Fields::new(&object);
        let mailbox = if object.contains_key("box") {
            f.one_of("box", &["inbox", "sent"]).map(mailbox)
        } else {
            Some(MailBox::Inbox)
        };
        let page = match object.get("page").and_then(Value::as_str) {
            Some(text) => f.checked_int("page", js_number(text), 1.0, Some(1_000_000.0)),
            None => Some(1),
        };
        f.finish(|| {
            Some(Self {
                mailbox: mailbox?,
                page: page?,
            })
        })
    }
}

// `POST /api/mail/open` 본문(`z.strictObject({ box, id: z.string().max(64) })`).
#[derive(Debug, Clone, Serialize, ToSchema)]
#[schema(as = MailOpen)]
pub(super) struct OpenRequest {
    #[serde(rename = "box")]
    #[schema(rename = "box", pattern = "^(inbox|sent)$")]
    pub mailbox_name: String,
    #[schema(max_length = 64)]
    pub id: String,
    #[serde(skip)]
    #[schema(ignore)]
    pub mailbox: Option<MailBox>,
}

impl OpenRequest {
    pub(super) fn parse(input: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(input)?;
        let mut f = Fields::new(object);
        let mailbox = f.one_of("box", &["inbox", "sent"]);
        let id = f.string("id").and_then(|value| {
            if length(value) > 64 {
                f.fail("id", too_big(64));
                None
            } else {
                Some(value.to_owned())
            }
        });
        f.strict(&["box", "id"]);
        f.finish(|| {
            let name = mailbox?;
            Some(Self {
                mailbox_name: name.to_owned(),
                id: id?,
                mailbox: Some(self::mailbox(name)),
            })
        })
    }
}

/// `inboxKey.parse(id)`(imap.ts:84): 경로 없는 422. 맞으면 (uidValidity, uid) 원문이다.
pub(super) fn inbox_key(id: &str) -> Result<(&str, &str), ApiProblem> {
    let digits = |part: &str, max: usize| {
        (1..=max).contains(&part.len())
            && part.bytes().all(|b| b.is_ascii_digit())
            && !part.starts_with('0')
    };
    id.split_once(':')
        .filter(|(validity, uid)| digits(validity, 20) && digits(uid, 10))
        .ok_or_else(|| validation_problem([(Vec::new(), pattern(INBOX_KEY_PATTERN))]))
}

// 발송 상태(`Delivery`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
#[schema(as = MailDelivery)]
pub(crate) enum Delivery {
    Submitting,
    Accepted,
    Failed,
    Unknown,
}

impl Delivery {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Submitting => "submitting",
            Self::Accepted => "accepted",
            Self::Failed => "failed",
            Self::Unknown => "unknown",
        }
    }

    pub(super) fn from_db(value: &str) -> Self {
        match value {
            "accepted" => Self::Accepted,
            "failed" => Self::Failed,
            "unknown" => Self::Unknown,
            _ => Self::Submitting,
        }
    }
}

// 목록 한 행(`MailRow`). 받은편지함은 unread, 보낸편지함은 state만 있다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct MailRow {
    pub id: String,
    pub address: String,
    pub subject: String,
    pub date: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub unread: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub state: Option<Delivery>,
}

// 목록(`MailPage`).
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MailPage {
    pub address: String,
    pub rows: Vec<MailRow>,
    pub has_next: bool,
}

// 열어 본 메일(`MailDetail`).
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MailDetail {
    #[serde(flatten)]
    pub row: MailRow,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub reply_address: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub message_id: Option<String>,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use serde_json::json;

    use super::*;

    fn issues(problem: &ApiProblem) -> Vec<(Value, String)> {
        problem
            .issues
            .as_deref()
            .unwrap_or_default()
            .iter()
            .map(|issue| {
                (
                    issue["path"].clone(),
                    issue["message"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    }

    /// 기대값은 Node 24, Zod 4.6.6 `z.email().safeParse`로 잰 값이다.
    #[test]
    fn email_matches_zod() {
        let cases = [
            ("a.b@c.de", true),
            ("a..b@c.de", false),
            (".a@c.de", false),
            ("a.@c.de", false),
            ("a'b@c.de", true),
            ("'a@c.de", true),
            ("a'@c.de", false),
            ("a+b@c-d.e.fg", true),
            ("a@-c.de", false),
            ("a@c.d", false),
            ("a@c.d1", false),
            ("A_B@X.COM", true),
            ("가@c.de", false),
            ("a@c..de", false),
            ("a@c.de ", false),
            ("a@b@c.de", false),
            ("@c.de", false),
            ("a@.de", false),
            ("a@c-.de", true),
            ("a@c.de.", false),
            ("a@c", false),
            ("a-@c.de", true),
            ("_@c.de", true),
            ("a@c_d.de", false),
            ("a@1c.de", true),
            ("a@c.d-e", false),
            ("a@c.de1x", false),
            ("a@C.DE", true),
            ("a.b.c@d.e.f.gh", true),
            ("a.'b@c.de", true),
            ("a@xn--c.de", true),
            ("a@c.-de", false),
            ("a'.b@c.de", true),
            ("a%b@c.de", false),
            ("partner@partner.example.test", true),
        ];
        for (value, expected) in cases {
            assert_eq!(is_email(value), expected, "{value}");
        }
    }

    /// 기대값은 Node `/^<[^<>\s]+>$/.test`로 잰 값이다.
    #[test]
    fn message_id_pattern_matches_javascript() {
        let cases = [
            ("<a@b>", true),
            ("<a b>", false),
            ("<a\u{a0}b>", false),
            ("<a\u{3000}b>", false),
            ("<a\u{feff}b>", false),
            ("<a\u{2028}b>", false),
            ("<a\u{85}b>", true),
            ("<>", false),
            ("<a<b>", false),
            ("<😀>", true),
            ("<a\u{200b}b>", true),
            ("<a\u{180e}b>", true),
        ];
        for (value, expected) in cases {
            assert_eq!(is_message_id(value), expected, "{value:?}");
        }
    }

    /// 기대값은 `mailCompose.safeParse(...).error.issues`로 잰 값이다.
    #[test]
    fn compose_issues_match_zod() {
        let id = "6f1c2a1e-0000-4000-8000-000000000001";
        let cases = [
            (
                json!(null),
                vec![(json!([]), "Invalid input: expected object, received null")],
            ),
            (
                json!({}),
                vec![
                    (
                        json!(["requestId"]),
                        "Invalid input: expected string, received undefined",
                    ),
                    (
                        json!(["recipient"]),
                        "Invalid input: expected string, received undefined",
                    ),
                    (
                        json!(["subject"]),
                        "Invalid input: expected string, received undefined",
                    ),
                    (
                        json!(["body"]),
                        "Invalid input: expected string, received undefined",
                    ),
                ],
            ),
            (
                json!({"requestId": "x", "recipient": "invalid", "subject": "  ", "body": "   ", "inReplyTo": "bad", "extra": 1}),
                vec![
                    (json!(["requestId"]), "Invalid UUID"),
                    (json!(["recipient"]), "Invalid email address"),
                    (
                        json!(["subject"]),
                        "Too small: expected string to have >=1 characters",
                    ),
                    (
                        json!(["subject"]),
                        "Invalid string: must match pattern /^[^\\r\\n]+$/",
                    ),
                    (json!(["body"]), "Invalid input"),
                    (
                        json!(["inReplyTo"]),
                        "Invalid string: must match pattern /^<[^<>\\s]+>$/",
                    ),
                    (json!([]), "Unrecognized key: \"extra\""),
                ],
            ),
            (
                json!({"requestId": 1, "recipient": null, "subject": 3, "body": [], "inReplyTo": 5}),
                vec![
                    (
                        json!(["requestId"]),
                        "Invalid input: expected string, received number",
                    ),
                    (
                        json!(["recipient"]),
                        "Invalid input: expected string, received null",
                    ),
                    (
                        json!(["subject"]),
                        "Invalid input: expected string, received number",
                    ),
                    (
                        json!(["body"]),
                        "Invalid input: expected string, received array",
                    ),
                    (
                        json!(["inReplyTo"]),
                        "Invalid input: expected string, received number",
                    ),
                ],
            ),
            (
                json!({"requestId": id, "recipient": "x".repeat(260), "subject": "a\rb", "body": " ".repeat(50001), "inReplyTo": "x".repeat(501)}),
                vec![
                    (json!(["recipient"]), "Invalid email address"),
                    (
                        json!(["recipient"]),
                        "Too big: expected string to have <=254 characters",
                    ),
                    (
                        json!(["subject"]),
                        "Invalid string: must match pattern /^[^\\r\\n]+$/",
                    ),
                    (
                        json!(["body"]),
                        "Too big: expected string to have <=50000 characters",
                    ),
                    (json!(["body"]), "Invalid input"),
                    (
                        json!(["inReplyTo"]),
                        "Too big: expected string to have <=500 characters",
                    ),
                    (
                        json!(["inReplyTo"]),
                        "Invalid string: must match pattern /^<[^<>\\s]+>$/",
                    ),
                ],
            ),
            (
                json!({"requestId": id, "recipient": "a@b.cd", "subject": "😀".repeat(201), "body": "b"}),
                vec![(
                    json!(["subject"]),
                    "Too big: expected string to have <=200 characters",
                )],
            ),
            (
                json!({"requestId": id, "recipient": "a..b@ax.example.test", "subject": format!("\n{}", "a".repeat(201)), "body": "\u{3000}\u{feff}\u{a0}"}),
                vec![
                    (json!(["recipient"]), "Invalid email address"),
                    (
                        json!(["subject"]),
                        "Too big: expected string to have <=200 characters",
                    ),
                    (json!(["body"]), "Invalid input"),
                ],
            ),
        ];
        for (input, expected) in cases {
            let problem = Compose::parse(&input).unwrap_err();
            let expected: Vec<(Value, String)> = expected
                .into_iter()
                .map(|(path, message)| (path, message.to_owned()))
                .collect();
            assert_eq!(issues(&problem), expected, "{input}");
        }
    }

    #[test]
    fn compose_output_matches_zod() {
        let parsed = Compose::parse(&json!({
            "requestId": "6F1C2A1E-0000-4000-8000-000000000001",
            "recipient": "a@b.cd",
            "subject": "  hi  ",
            "body": " x ",
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&parsed).unwrap(),
            json!({"requestId": "6F1C2A1E-0000-4000-8000-000000000001", "recipient": "a@b.cd", "subject": "hi", "body": " x ", "inReplyTo": null})
        );
        // U+0085는 JS trim이 지우지 않는다.
        assert_eq!(
            Compose::parse(&json!({"requestId": "6f1c2a1e-0000-4000-8000-000000000001", "recipient": "a@b.cd", "subject": "a\u{2028}b", "body": "\u{85}", "inReplyTo": "<a@b>"}))
                .unwrap()
                .in_reply_to
                .as_deref(),
            Some("<a@b>")
        );
        // 이모지 200개(UTF-16 400단위)는 받는다.
        assert!(Compose::parse(&json!({"requestId": "6f1c2a1e-0000-4000-8000-000000000001", "recipient": "a@b.cd", "subject": "😀".repeat(200), "body": "b"})).is_ok());
    }

    #[test]
    fn list_query_matches_zod() {
        let ok = |query: &str| ListQuery::parse(Some(query)).unwrap();
        assert_eq!(
            ListQuery::parse(None).unwrap(),
            ListQuery {
                mailbox: MailBox::Inbox,
                page: 1
            }
        );
        assert_eq!(
            ok("page=0&page=%200x1%20&extra=1&box=inbox&box=sent"),
            ListQuery {
                mailbox: MailBox::Sent,
                page: 1
            }
        );
        assert_eq!(
            ok("page=+16+"),
            ListQuery {
                mailbox: MailBox::Inbox,
                page: 16
            }
        );
        let failed = |query: &str| issues(&ListQuery::parse(Some(query)).unwrap_err());
        assert_eq!(
            failed("box=trash&page=0"),
            vec![
                (
                    json!(["box"]),
                    "Invalid option: expected one of \"inbox\"|\"sent\"".to_owned()
                ),
                (
                    json!(["page"]),
                    "Too small: expected number to be >=1".to_owned()
                ),
            ]
        );
        assert_eq!(
            failed("page=abc"),
            vec![(
                json!(["page"]),
                "Invalid input: expected number, received NaN".to_owned()
            )]
        );
        assert_eq!(
            failed("page=1.5"),
            vec![(
                json!(["page"]),
                "Invalid input: expected int, received number".to_owned()
            )]
        );
        assert_eq!(
            failed("box=sent&page=1000001"),
            vec![(
                json!(["page"]),
                "Too big: expected number to be <=1000000".to_owned()
            )]
        );
        assert_eq!(
            failed("page=&page=0"),
            vec![(
                json!(["page"]),
                "Too small: expected number to be >=1".to_owned()
            )]
        );
        assert_eq!(
            failed("page="),
            vec![(
                json!(["page"]),
                "Too small: expected number to be >=1".to_owned()
            )]
        );
    }

    #[test]
    fn open_request_matches_zod() {
        let failed = |input: Value| issues(&OpenRequest::parse(&input).unwrap_err());
        assert_eq!(
            failed(json!({"box": "trash", "id": 1, "x": 2})),
            vec![
                (
                    json!(["box"]),
                    "Invalid option: expected one of \"inbox\"|\"sent\"".to_owned()
                ),
                (
                    json!(["id"]),
                    "Invalid input: expected string, received number".to_owned()
                ),
                (json!([]), "Unrecognized key: \"x\"".to_owned()),
            ]
        );
        assert_eq!(
            failed(json!({"box": "inbox", "id": "1".repeat(65)})),
            vec![(
                json!(["id"]),
                "Too big: expected string to have <=64 characters".to_owned()
            )]
        );
        assert_eq!(
            failed(json!(null)),
            vec![(
                json!([]),
                "Invalid input: expected object, received null".to_owned()
            )]
        );
        let ok = OpenRequest::parse(&json!({"box": "sent", "id": "😀".repeat(64)})).unwrap();
        assert_eq!(ok.mailbox, Some(MailBox::Sent));
    }

    #[test]
    fn inbox_key_matches_contract() {
        assert_eq!(inbox_key("1797274784:1").unwrap(), ("1797274784", "1"));
        assert!(inbox_key(&format!("{}:{}", "9".repeat(20), "9".repeat(10))).is_ok());
        for bad in [
            "0:1",
            "1:0",
            "1",
            "1:",
            ":1",
            "1:1:1",
            "a:1",
            &format!("{}:1", "1".repeat(21)),
            &format!("1:{}", "1".repeat(11)),
            "１:1",
        ] {
            let problem = inbox_key(bad).unwrap_err();
            assert_eq!(
                issues(&problem),
                vec![(
                    json!([]),
                    "Invalid string: must match pattern /^[1-9]\\d{0,19}:[1-9]\\d{0,9}$/"
                        .to_owned()
                )],
                "{bad}"
            );
        }
    }
}
