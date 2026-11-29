mod compose;

use crate::api::Failure;
use crate::native::{Client, Route, register_draft, run};
use crate::ui::{button, date_time, palette, prefs, row_height, text};
use compose::{Attempt, Invalid, Letter, submission};
use gpui::{AnyElement, AnyView, App, Context, Entity, Window, div, prelude::*, px};
use gpui_component::{
    Disableable,
    button::{Button, ButtonVariants},
    input::{Input, InputState},
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Folder {
    Inbox,
    Sent,
}

impl Folder {
    fn name(self, cx: &App) -> String {
        match self {
            Self::Inbox => text(cx, "받은편지함", "Inbox"),
            Self::Sent => text(cx, "보낸편지함", "Sent"),
        }
    }
    fn list(self, page: u32) -> String {
        let folder = match self {
            Self::Inbox => "inbox",
            Self::Sent => "sent",
        };
        format!("/api/mail?box={folder}&page={page}")
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Delivery {
    Submitting,
    Accepted,
    Failed,
    Unknown,
}
impl Delivery {
    fn label(self, cx: &App) -> String {
        match self {
            Self::Submitting => text(cx, "전송 처리 중", "Submitting"),
            Self::Accepted => text(cx, "메일 서버 접수", "Accepted"),
            Self::Failed => text(cx, "전송 실패", "Failed"),
            Self::Unknown => text(cx, "접수 여부 확인 필요", "Check delivery status"),
        }
    }
}

#[derive(Debug, Deserialize)]
struct Row {
    id: String,
    address: String,
    subject: String,
    date: String,
    unread: Option<bool>,
    state: Option<Delivery>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Listing {
    address: String,
    rows: Vec<Row>,
    has_next: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    #[serde(flatten)]
    row: Row,
    body: String,
    reply_address: Option<String>,
    message_id: Option<String>,
}

#[derive(Serialize)]
struct Open<'a> {
    #[serde(rename = "box")]
    folder: Folder,
    id: &'a str,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Send<'a> {
    request_id: &'a str,
    recipient: &'a str,
    subject: &'a str,
    body: &'a str,
    in_reply_to: Option<&'a str>,
}
impl<'a> From<&'a Attempt> for Send<'a> {
    fn from(a: &'a Attempt) -> Self {
        Self {
            request_id: &a.id,
            recipient: &a.letter.recipient,
            subject: &a.letter.subject,
            body: &a.letter.body,
            in_reply_to: a.letter.in_reply_to.as_deref(),
        }
    }
}

struct Draft {
    original: Letter,
    to: Entity<InputState>,
    subject: Entity<InputState>,
    body: Entity<InputState>,
    pending: Option<Attempt>,
}
impl Draft {
    fn new(original: Letter, win: &mut Window, cx: &mut Context<Mailbox>) -> Self {
        let to = cx.new(|cx| InputState::new(win, cx).default_value(original.recipient.clone()));
        let subject = cx.new(|cx| InputState::new(win, cx).default_value(original.subject.clone()));
        let body = cx.new(|cx| {
            InputState::new(win, cx)
                .multi_line(true)
                .rows(8)
                .default_value(original.body.clone())
        });
        Self {
            original,
            to,
            subject,
            body,
            pending: None,
        }
    }
    fn input(&self, cx: &App) -> Letter {
        Letter {
            recipient: self.to.read(cx).value().to_string(),
            subject: self.subject.read(cx).value().to_string(),
            body: self.body.read(cx).value().to_string(),
            in_reply_to: self.original.in_reply_to.clone(),
        }
    }
    fn recovery(&self, cx: &App) -> String {
        self.input(cx).recover(&self.original)
    }
}

#[derive(Clone, Copy)]
enum Notice {
    Sent,
    Reserved,
    Failed,
    Unconfirmed,
    Invalid(Invalid),
}
impl Notice {
    fn label(self, cx: &App) -> String {
        match self {
            Self::Sent => text(
                cx,
                "메일 서버가 발송 요청을 접수했습니다.",
                "The mail server accepted the message.",
            ),
            Self::Reserved => text(
                cx,
                "보낸편지함에서 접수 상태를 확인하세요.",
                "Check the delivery state in Sent.",
            ),
            Self::Failed => text(
                cx,
                "메일 서버가 발송을 거부했습니다. 주소를 확인하고 다시 보내세요.",
                "The server rejected the message. Check the address and try again.",
            ),
            Self::Unconfirmed => text(
                cx,
                "발송 결과를 확인하지 못했습니다. 같은 요청으로 결과를 확인하세요.",
                "Delivery is unconfirmed. Check the result using the original request.",
            ),
            Self::Invalid(Invalid::Recipient) => text(
                cx,
                "받는 사람의 이메일 주소를 확인하세요.",
                "Check the recipient email address.",
            ),
            Self::Invalid(Invalid::Subject) => text(
                cx,
                "제목은 한 줄로 200자 이내로 입력하세요.",
                "Enter a subject on one line, up to 200 characters.",
            ),
            Self::Invalid(Invalid::Body) => text(
                cx,
                "본문을 50,000자 이내로 입력하세요.",
                "Enter a message of up to 50,000 characters.",
            ),
        }
    }
}

struct Mailbox {
    client: Client,
    folder: Folder,
    page: u32,
    listing: Option<Listing>,
    detail: Option<Message>,
    draft: Option<Draft>,
    composing: bool,
    loading: bool,
    notice: Option<Notice>,
    error: Option<Failure>,
}

pub fn view(_route: Route, client: Client, _: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| {
        let mut m = Mailbox {
            client,
            folder: Folder::Inbox,
            page: 1,
            listing: None,
            detail: None,
            draft: None,
            composing: false,
            loading: false,
            notice: None,
            error: None,
        };
        register_draft(cx, |this: &Mailbox, cx: &App| {
            this.draft
                .as_ref()
                .map(|d| d.recovery(cx))
                .unwrap_or_default()
        });
        if m.client.can("mail.use") {
            m.load(cx);
        }
        m
    })
    .into()
}

impl Mailbox {
    fn load(&mut self, cx: &mut Context<Self>) {
        if self.loading {
            return;
        }
        self.loading = true;
        self.error = None;
        self.listing = None;
        let client = self.client.clone();
        let path = self.folder.list(self.page);
        run(
            cx,
            move || client.get::<Listing>(&path),
            |this, result, cx| {
                this.loading = false;
                match result {
                    Ok(page) => this.listing = Some(page),
                    Err(e) => this.error = Some(e),
                }
                cx.notify();
            },
        );
        cx.notify();
    }
    fn navigate(&mut self, box_: Folder, page: u32, cx: &mut Context<Self>) {
        if self.loading {
            return;
        }
        self.folder = box_;
        self.page = page;
        self.composing = false;
        self.detail = None;
        self.notice = None;
        self.load(cx);
    }
    fn open(&mut self, id: String, cx: &mut Context<Self>) {
        if self.loading {
            return;
        }
        self.loading = true;
        self.error = None;
        self.notice = None;
        let client = self.client.clone();
        let folder = self.folder;
        run(
            cx,
            move || client.post::<Message>("/api/mail/open", &Open { folder, id: &id }),
            |this, result, cx| {
                this.loading = false;
                match result {
                    Ok(message) => {
                        if let Some(row) = this
                            .listing
                            .as_mut()
                            .and_then(|p| p.rows.iter_mut().find(|r| r.id == message.row.id))
                        {
                            row.unread = Some(false);
                        }
                        this.detail = Some(message);
                    }
                    Err(e) => {
                        if matches!(e.status(), Some(401 | 403)) {
                            this.listing = None;
                        }
                        this.error = Some(e)
                    }
                }
                cx.notify();
            },
        );
        cx.notify();
    }
    fn compose(&mut self, replacement: Option<Letter>, win: &mut Window, cx: &mut Context<Self>) {
        if self.loading {
            return;
        }
        if let Some(reply) = replacement {
            if self
                .draft
                .as_ref()
                .is_some_and(|d| d.input(cx) != d.original || d.pending.is_some())
            {
                self.composing = true;
                self.confirm_discard(Some(reply), win, cx);
                cx.notify();
                return;
            }
            self.draft = Some(Draft::new(reply, win, cx));
        } else if self.draft.is_none() {
            self.draft = Some(Draft::new(Letter::default(), win, cx));
        }
        self.composing = true;
        self.error = None;
        self.notice = None;
        if let Some(d) = &self.draft {
            let first = if d.original.in_reply_to.is_some() || !d.original.recipient.is_empty() {
                &d.body
            } else {
                &d.to
            };
            first.update(cx, |field, cx| field.focus(win, cx));
        }
        cx.notify();
    }
    fn reply(&mut self, win: &mut Window, cx: &mut Context<Self>) {
        if let Some(m) = &self.detail {
            let letter = Letter::reply(
                m.reply_address.as_deref().unwrap_or(&m.row.address),
                &m.row.subject,
                m.message_id.clone(),
            );
            self.compose(Some(letter), win, cx);
        }
    }
    fn cancel(&mut self, win: &mut Window, cx: &mut Context<Self>) {
        if self.loading {
            return;
        }
        if self
            .draft
            .as_ref()
            .is_some_and(|d| d.pending.is_some() || d.input(cx) != d.original)
        {
            self.confirm_discard(None, win, cx);
        } else {
            self.draft = None;
            self.composing = false;
            self.error = None;
            self.notice = None;
        }
        cx.notify();
    }
    fn confirm_discard(&self, reply: Option<Letter>, win: &mut Window, cx: &mut Context<Self>) {
        let owner = cx.weak_entity();
        let title = if self.draft.as_ref().is_some_and(|d| d.pending.is_some()) {
            text(
                cx,
                "발송 결과가 확인되지 않았습니다. 작성 내용을 버릴까요?",
                "Delivery is unconfirmed. Discard this draft?",
            )
        } else {
            text(cx, "작성 중인 메일을 버릴까요?", "Discard this draft?")
        };
        let label = text(cx, "버리기", "Discard draft");
        crate::ui::confirm_discard(win, cx, title, label, move |win, cx| {
            let _ = owner.update(cx, |this, cx| {
                this.draft = None;
                this.composing = false;
                this.error = None;
                this.notice = None;
                if let Some(letter) = reply.clone() {
                    this.compose(Some(letter), win, cx);
                }
                cx.notify();
            });
        });
    }
    fn send(&mut self, cx: &mut Context<Self>) {
        if self.loading {
            return;
        }
        let Some(draft) = self.draft.as_ref() else {
            return;
        };
        let attempt = match submission(draft.pending.as_ref(), &draft.input(cx), || {
            uuid::Uuid::new_v4().to_string()
        }) {
            Ok(a) => a,
            Err(e) => {
                self.notice = Some(Notice::Invalid(e));
                cx.notify();
                return;
            }
        };
        let client = self.client.clone();
        self.draft.as_mut().unwrap().pending = Some(attempt.clone());
        self.loading = true;
        self.notice = None;
        self.error = None;
        run(
            cx,
            move || client.post::<Row>("/api/mail", &Send::from(&attempt)),
            |this, result, cx| {
                this.loading = false;
                match result {
                    Ok(row) if row.state == Some(Delivery::Failed) => {
                        if let Some(draft) = this.draft.as_mut() {
                            draft.pending = None;
                        }
                        this.notice = Some(Notice::Failed);
                    }
                    Ok(row) => {
                        this.composing = false;
                        this.draft = None;
                        this.detail = None;
                        this.folder = Folder::Sent;
                        this.page = 1;
                        this.notice = Some(if row.state == Some(Delivery::Accepted) {
                            Notice::Sent
                        } else {
                            Notice::Reserved
                        });
                        this.load(cx);
                    }
                    Err(e) => {
                        if e.status() == Some(403) {
                            this.listing = None;
                            this.detail = None;
                        }
                        if matches!(e.status(), Some(400 | 413 | 415 | 422 | 429)) {
                            if let Some(draft) = this.draft.as_mut() {
                                draft.pending = None;
                            }
                        } else {
                            this.notice = Some(Notice::Unconfirmed);
                        }
                        this.error = Some(e);
                    }
                }
                cx.notify();
            },
        );
        cx.notify();
    }

    fn editor(&self, cx: &mut Context<Self>) -> AnyElement {
        let d = self.draft.as_ref().unwrap();
        let p = palette(cx);
        let locked = self.loading || d.pending.is_some();
        let caption = if d.pending.is_some() {
            text(cx, "발송 결과 확인", "Check send result")
        } else {
            text(cx, "보내기", "Send")
        };
        let actions = div()
            .flex_none()
            .flex()
            .items_center()
            .gap_2()
            .pt_2()
            .border_t_1()
            .border_color(p.line)
            .child(
                Button::new("mail-send")
                    .primary()
                    .label(caption)
                    .disabled(self.loading)
                    .on_click(cx.listener(|this, _, _, cx| this.send(cx))),
            )
            .child(
                Button::new("mail-cancel")
                    .label(text(cx, "작성 취소", "Discard draft"))
                    .disabled(self.loading)
                    .on_click(cx.listener(|this, _, win, cx| this.cancel(win, cx))),
            );
        let heading = if !d.original.recipient.is_empty() {
            text(cx, "답장 쓰기", "Compose reply")
        } else {
            text(cx, "새 메일", "New message")
        };
        let fields = div()
            .id("mail-fields")
            .min_h_0()
            .flex_1()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_2()
            .child(div().text_xl().child(heading))
            .child(text(cx, "받는 사람", "To"))
            .child(Input::new(&d.to).disabled(locked))
            .child(text(cx, "제목", "Subject"))
            .child(Input::new(&d.subject).disabled(locked))
            .child(text(cx, "본문", "Message"))
            .child(Input::new(&d.body).h(px(200.)).disabled(locked));
        div()
            .min_h_0()
            .flex_1()
            .flex()
            .flex_col()
            .gap_2()
            .child(fields)
            .child(actions)
            .into_any_element()
    }
    fn reading(&self, m: &Message, cx: &mut Context<Self>) -> AnyElement {
        let p = palette(cx);
        let mut a = div().flex().items_center().gap_2().child(button(
            "mail-back",
            text(cx, "목록으로", "Back to list"),
            cx.listener(|this, _, _, cx| {
                this.detail = None;
                this.error = None;
                cx.notify()
            }),
        ));
        if self.folder == Folder::Inbox {
            a = a.child(button(
                "mail-reply",
                text(cx, "답장", "Reply"),
                cx.listener(|this, _, win, cx| this.reply(win, cx)),
            ));
        }
        let direction = if self.folder == Folder::Inbox {
            text(cx, "보낸 사람", "From")
        } else {
            text(cx, "받는 사람", "To")
        };
        div()
            .flex()
            .flex_col()
            .gap_3()
            .child(a)
            .child(
                div()
                    .text_xl()
                    .font_weight(gpui::FontWeight::SEMIBOLD)
                    .child(m.row.subject.clone()),
            )
            .child(div().text_sm().text_color(p.muted).child(format!(
                "{direction}   {}    {}",
                m.row.address,
                date_time(cx, &m.row.date)
            )))
            .child(
                div()
                    .pt_4()
                    .border_t_1()
                    .border_color(p.line)
                    .child(m.body.clone()),
            )
            .into_any_element()
    }
    fn messages(&self, page: &Listing, cx: &mut Context<Self>) -> AnyElement {
        let p = palette(cx);
        let mut rows = div().flex().flex_col().gap_1();
        rows = rows.child(
            div()
                .text_sm()
                .text_color(p.muted)
                .child(page.address.clone()),
        );
        if page.rows.is_empty() {
            rows = rows.child(div().py_4().child(if self.folder == Folder::Inbox {
                text(cx, "받은 메일이 없습니다.", "Your inbox is empty.")
            } else {
                text(cx, "보낸 메일이 없습니다.", "No sent messages.")
            }));
        }
        for (i, row) in page.rows.iter().enumerate() {
            let id = row.id.clone();
            let state = if self.folder == Folder::Inbox {
                if row.unread.unwrap_or(false) {
                    text(cx, "안 읽음", "Unread")
                } else {
                    text(cx, "읽음", "Read")
                }
            } else {
                row.state.map(|s| s.label(cx)).unwrap_or_default()
            };
            rows = rows.child(
                div()
                    .id(("message", i))
                    .tab_index(0)
                    .flex()
                    .flex_col()
                    .gap_1()
                    .min_h(row_height(cx))
                    .py(if prefs(cx).compact { px(2.) } else { px(8.) })
                    .px_2()
                    .border_b_1()
                    .border_color(p.line)
                    .cursor_pointer()
                    .hover(|s| s.bg(p.selected))
                    .focus(|s| s.border_1().border_color(p.accent))
                    .on_click(cx.listener(move |this, _, _, cx| this.open(id.clone(), cx)))
                    .child(
                        div()
                            .font_weight(if row.unread == Some(true) {
                                gpui::FontWeight::SEMIBOLD
                            } else {
                                gpui::FontWeight::NORMAL
                            })
                            .child(row.subject.clone()),
                    )
                    .child(div().text_sm().text_color(p.muted).child(format!(
                        "{}    {}    {}",
                        row.address,
                        date_time(cx, &row.date),
                        state
                    ))),
            );
        }
        if self.page > 1 || page.has_next {
            let mut pager = div().flex().items_center().gap_2().pt_3();
            if self.page > 1 {
                pager = pager.child(button(
                    "mail-prev",
                    text(cx, "이전", "Previous"),
                    cx.listener(|this, _, _, cx| this.navigate(this.folder, this.page - 1, cx)),
                ));
            }
            pager = pager.child(format!("{} / {}", self.folder.name(cx), self.page));
            if page.has_next {
                pager = pager.child(button(
                    "mail-next",
                    text(cx, "다음", "Next"),
                    cx.listener(|this, _, _, cx| this.navigate(this.folder, this.page + 1, cx)),
                ));
            }
            rows = rows.child(pager);
        }
        rows.into_any_element()
    }
}

fn message_for(error: &Failure, cx: &App) -> String {
    let korean = error.message();
    let english = match korean.as_str() {
        "메일을 찾을 수 없습니다." => "Message not found.",
        "같은 요청 ID의 메일 내용이 다릅니다." => {
            "This request ID belongs to different mail content."
        }
        "받은편지함에 연결하지 못했습니다. 다시 조회하세요." => {
            "Could not connect to the inbox. Try again."
        }
        "메일이 이동되었거나 삭제되었습니다. 목록을 다시 조회하세요." => {
            "This message was moved or deleted. Refresh the list."
        }
        "10 MiB를 넘는 메일은 연결한 메일 서비스에서 열어 주세요." => {
            "Open messages over 10 MiB in your mail provider."
        }
        "이 계정의 메일 연결 설정을 확인하세요." => {
            "Check the mail connection settings for this account."
        }
        _ if error.status() == Some(403) => "You cannot access this mailbox.",
        _ if error.status() == Some(422) => "Check the recipient, subject and body.",
        _ => "The mail request failed. Check the connection and try again.",
    };
    text(cx, &korean, english)
}
impl Render for Mailbox {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = palette(cx);
        let mut base = div()
            .id("mail-workspace")
            .size_full()
            .min_h_0()
            .when(self.composing, |s| s.overflow_hidden())
            .when(!self.composing, |s| s.overflow_y_scroll())
            .flex()
            .flex_col()
            .gap_3()
            .text_color(p.text);
        if !self.client.can("mail.use") {
            return base.child(text(
                cx,
                "메일 사용 권한이 없습니다.",
                "You cannot access this mailbox.",
            ));
        }
        let mut bar = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap_2()
            .pb_2()
            .border_b_1()
            .border_color(p.line);
        for folder in [Folder::Inbox, Folder::Sent] {
            let active = self.folder == folder && !self.composing;
            bar = bar.child(
                button(
                    if folder == Folder::Inbox {
                        "mail-inbox"
                    } else {
                        "mail-sent"
                    },
                    folder.name(cx),
                    cx.listener(move |this, _, _, cx| this.navigate(folder, 1, cx)),
                )
                .when(active, |b| b.bg(p.selected)),
            );
        }
        if !self.composing {
            bar = bar.child(button(
                "mail-compose",
                if self.draft.is_some() {
                    text(cx, "작성 중 메일", "Resume draft")
                } else {
                    text(cx, "메일 쓰기", "Compose")
                },
                cx.listener(|this, _, win, cx| this.compose(None, win, cx)),
            ));
        }
        if !self.composing && self.detail.is_none() {
            bar = bar.child(button(
                "mail-refresh",
                text(cx, "새로고침", "Refresh"),
                cx.listener(|this, _, _, cx| this.load(cx)),
            ));
        }
        base = base.child(bar);
        if self.loading {
            base = base.child(div().text_sm().text_color(p.muted).child(text(
                cx,
                "처리 중입니다.",
                "Working…",
            )));
        }
        if let Some(e) = &self.error {
            base = base.child(div().text_color(p.danger).child(message_for(e, cx)));
        }
        if let Some(n) = self.notice {
            base = base.child(div().child(n.label(cx)));
        }
        if self.composing && self.draft.is_some() {
            base = base.child(self.editor(cx))
        } else if let Some(m) = &self.detail {
            base = base.child(self.reading(m, cx))
        } else if let Some(page) = &self.listing {
            base = base.child(self.messages(page, cx))
        }
        base
    }
}

#[cfg(test)]
mod integration {
    use super::*;
    use crate::api::Api;
    use std::time::{Duration, Instant};

    // This fixture address space belongs only to the dedicated Compose GreenMail project.
    struct FixtureClient(Client);
    impl Drop for FixtureClient {
        fn drop(&mut self) {
            let _ = self.0.api.logout(&self.0.session);
        }
    }
    fn fixture_login(user: &str) -> FixtureClient {
        let api = Api::new();
        let session = api
            .login(
                user,
                &std::env::var("LOCAL_FIXTURE_PASSWORD").expect("test fixture password"),
            )
            .unwrap();
        FixtureClient(Client::connect(api, session).unwrap())
    }
    fn wait_inbox(client: &Client, subject: &str) -> Row {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let page = client.get::<Listing>(&Folder::Inbox.list(1)).unwrap();
            if let Some(row) = page.rows.into_iter().find(|m| m.subject == subject) {
                return row;
            }
            assert!(
                Instant::now() < deadline,
                "fixture inbox did not receive the message"
            );
            std::thread::sleep(Duration::from_millis(150));
        }
    }
    #[test]
    #[ignore = "requires dedicated loopback test GreenMail at port 3197"]
    fn greenmail_send_retry_open_and_reply() {
        assert_eq!(
            std::env::var("AX_APPROVALS_PROFILE").as_deref(),
            Ok("benchmark")
        );
        assert_eq!(
            std::env::var("AX_WORKSPACE_TEST_PORT").as_deref(),
            Ok("3197")
        );
        assert_eq!(crate::api::local_origin(), "http://localhost:3197");
        let author = fixture_login("purchase-user");
        let reader = fixture_login("purchase-buyer");
        let author_box = author.0.get::<Listing>(&Folder::Inbox.list(1)).unwrap();
        let reader_box = reader.0.get::<Listing>(&Folder::Inbox.list(1)).unwrap();
        assert_eq!(author_box.address, "purchase-user@ax.example.test");
        assert_eq!(reader_box.address, "purchase-buyer@ax.example.test");
        let subject = format!("네이티브 메일 검증 {}", uuid::Uuid::new_v4());
        let letter = Letter {
            recipient: reader_box.address,
            subject: subject.clone(),
            body: "검증용 원문입니다.\n회신을 확인합니다.".into(),
            in_reply_to: None,
        };
        let attempt = submission(None, &letter, || uuid::Uuid::new_v4().to_string()).unwrap();
        let sent: Row = author.0.post("/api/mail", &Send::from(&attempt)).unwrap();
        assert_eq!(sent.state, Some(Delivery::Accepted));
        let retry: Row = author.0.post("/api/mail", &Send::from(&attempt)).unwrap();
        assert_eq!(retry.id, sent.id);
        let stored: Message = author
            .0
            .post(
                "/api/mail/open",
                &Open {
                    folder: Folder::Sent,
                    id: &sent.id,
                },
            )
            .unwrap();
        assert_eq!(stored.body, letter.body);
        let incoming = wait_inbox(&reader.0, &subject);
        assert_eq!(incoming.unread, Some(true));
        let message: Message = reader
            .0
            .post(
                "/api/mail/open",
                &Open {
                    folder: Folder::Inbox,
                    id: &incoming.id,
                },
            )
            .unwrap();
        assert_eq!(message.body.trim_end().replace("\r\n", "\n"), letter.body);
        let refreshed = reader.0.get::<Listing>(&Folder::Inbox.list(1)).unwrap();
        assert_eq!(
            refreshed
                .rows
                .iter()
                .filter(|r| r.subject == subject)
                .count(),
            1
        );
        assert_eq!(
            refreshed
                .rows
                .iter()
                .find(|r| r.id == incoming.id)
                .unwrap()
                .unread,
            Some(false)
        );
        let reply = Letter {
            body: "확인했습니다.".into(),
            ..Letter::reply(
                message
                    .reply_address
                    .as_deref()
                    .unwrap_or(&message.row.address),
                &message.row.subject,
                message.message_id,
            )
        };
        assert_eq!(reply.recipient, author_box.address);
        assert!(reply.in_reply_to.is_some());
        let attempt = submission(None, &reply, || uuid::Uuid::new_v4().to_string()).unwrap();
        assert_eq!(
            reader
                .0
                .post::<Row>("/api/mail", &Send::from(&attempt))
                .unwrap()
                .state,
            Some(Delivery::Accepted)
        );
        let answer = wait_inbox(&author.0, &reply.subject);
        let answer: Message = author
            .0
            .post(
                "/api/mail/open",
                &Open {
                    folder: Folder::Inbox,
                    id: &answer.id,
                },
            )
            .unwrap();
        assert_eq!(answer.body.trim_end(), reply.body);
    }
}
