use crate::{
    native::{self, Client, Route},
    ui::{button, palette, text},
};
use gpui::{AnyElement, App, Context, Entity, FontWeight, Render, Window, div, prelude::*};
use gpui_component::input::{Input, InputState};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: Uuid,
    receipt: String,
    title: String,
    applicant: String,
    organization: String,
    submitted_at: String,
    current_step: Option<String>,
    status: String,
    kind: String,
}
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Page {
    rows: Vec<Summary>,
    has_next: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Doc {
    #[serde(flatten)]
    row: Summary,
    row_version: i64,
    policy_version: Option<i64>,
    allowed_actions: Vec<String>,
    steps: Vec<Step>,
    education: Option<Course>,
    purchase: Option<Purchase>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Step {
    label: String,
    name: String,
    status: String,
    acted_at: Option<String>,
    reason: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Course {
    course_id: String,
    course_code: String,
    course_name: String,
    reason: String,
}
#[derive(Deserialize)]
struct Purchase {
    lines: Vec<Line>,
    orders: Vec<crate::api::Order>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Line {
    id: Uuid,
    source_line_id: Uuid,
    code: String,
    name: String,
    quantity: i64,
    unit: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Operation {
    Approve,
    Reject,
    Withdraw,
    Copy,
}
impl Operation {
    fn required(self) -> &'static str {
        match self {
            Self::Approve | Self::Reject => "decide",
            Self::Withdraw => "withdraw",
            Self::Copy => "copy",
        }
    }
    fn title(self, cx: &App) -> String {
        let (ko, en) = match self {
            Self::Approve => ("승인", "Approve"),
            Self::Reject => ("반려", "Reject"),
            Self::Withdraw => ("신청 회수", "Withdraw"),
            Self::Copy => ("복사해 새로 작성", "Copy as new draft"),
        };
        text(cx, ko, en)
    }
}
#[derive(Clone)]
struct Command {
    op: Operation,
    url: String,
    body: Value,
}
enum Invalid {
    NotAllowed,
    Reason,
    Unsupported,
}
impl Doc {
    fn prepare(&self, op: Operation, reason: &str) -> Result<Command, Invalid> {
        if !self.allowed_actions.iter().any(|a| a == op.required()) {
            return Err(Invalid::NotAllowed);
        }
        let (url, mut body) = match op {
            Operation::Approve => (
                format!("/api/approvals/{}/decision", self.row.id),
                json!({"rowVersion":self.row_version,"decision":"APPROVED"}),
            ),
            Operation::Reject => {
                let reason = reason.trim();
                if reason.is_empty() || reason.encode_utf16().count() > 500 {
                    return Err(Invalid::Reason);
                }
                (
                    format!("/api/approvals/{}/decision", self.row.id),
                    json!({"rowVersion":self.row_version,"decision":"REJECTED","reason":reason}),
                )
            }
            Operation::Withdraw => (
                format!("/api/approvals/{}/withdraw", self.row.id),
                json!({"rowVersion":self.row_version}),
            ),
            Operation::Copy => match (&self.education, &self.purchase) {
                (Some(course), None) => (
                    "/api/requests".into(),
                    json!({"courseId":course.course_id,"reason":course.reason}),
                ),
                (None, Some(purchase)) => (
                    "/api/purchase-requests".into(),
                    json!({"lines":purchase.lines.iter().map(|l|json!({"id":Uuid::new_v4().to_string(),"itemId":l.id,"quantity":l.quantity})).collect::<Vec<_>>()}),
                ),
                _ => return Err(Invalid::Unsupported),
            },
        };
        body["requestId"] = Uuid::new_v4().to_string().into();
        Ok(Command { op, url, body })
    }
}
#[derive(Deserialize)]
struct ResultId {
    id: Uuid,
}

pub struct Documents {
    client: Client,
    route: Route,
    processed: bool,
    visit: u64,
    page_no: u32,
    list: Option<Page>,
    doc: Option<Doc>,
    reasons: HashMap<Uuid, Entity<InputState>>,
    busy: bool,
    error: Option<String>,
    notice: Option<Operation>,
    command: Option<Command>,
    confirm: Option<Operation>,
    detail_id: Option<Uuid>,
}
impl Documents {
    pub fn new(route: Route, client: Client, cx: &mut Context<Self>) -> Self {
        native::register_draft(cx, |this: &Self, cx| {
            this.reasons
                .values()
                .map(|v| v.read(cx).value().to_string())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n")
        });
        let mut page = Self {
            client,
            route,
            processed: false,
            visit: super::visit(route, cx),
            page_no: 1,
            list: None,
            doc: None,
            reasons: HashMap::new(),
            busy: false,
            error: None,
            notice: None,
            command: None,
            confirm: None,
            detail_id: None,
        };
        page.load(1, cx);
        page
    }
    fn capable(&self) -> bool {
        if matches!(self.route, Route::Submitted) {
            self.client.can("education.draft") || self.client.can("purchase.request")
        } else {
            self.client.can("approval.decide")
        }
    }
    fn load(&mut self, page: u32, cx: &mut Context<Self>) {
        if self.busy || self.command.is_some() || !self.capable() {
            return;
        }
        let bucket = if matches!(self.route, Route::Submitted) {
            "mine"
        } else if self.processed {
            "processed"
        } else {
            "pending"
        };
        self.busy = true;
        self.error = None;
        self.doc = None;
        self.detail_id = None;
        self.confirm = None;
        self.list = None;
        self.page_no = page;
        let api = self.client.clone();
        native::run(
            cx,
            move || api.get::<Page>(&format!("/api/approvals?box={bucket}&page={page}")),
            |this, r, cx| {
                this.busy = false;
                match r {
                    Ok(p) => this.list = Some(p),
                    Err(e) => this.error = Some(e.message()),
                };
                cx.notify();
            },
        );
        cx.notify();
    }
    fn open(&mut self, id: Uuid, cx: &mut Context<Self>) {
        if self.busy || self.command.is_some() || !self.capable() {
            return;
        }
        self.busy = true;
        self.error = None;
        self.confirm = None;
        self.doc = None;
        self.detail_id = Some(id);
        let api = self.client.clone();
        native::run(
            cx,
            move || api.get::<Doc>(&format!("/api/approvals/{id}")),
            |this, r, cx| {
                this.busy = false;
                match r {
                    Ok(doc) => this.doc = Some(doc),
                    Err(e) => {
                        if matches!(e.status(), Some(401 | 403)) {
                            this.list = None
                        }
                        this.error = Some(e.message())
                    }
                };
                cx.notify();
            },
        );
        cx.notify();
    }
    fn start(&mut self, op: Operation, cx: &mut Context<Self>) {
        if self.busy || self.command.is_some() {
            return;
        }
        let Some(doc) = &self.doc else { return };
        let reason = self
            .reasons
            .get(&doc.row.id)
            .map(|s| s.read(cx).value().to_string())
            .unwrap_or_default();
        match doc.prepare(op, &reason) {
            Ok(command) => {
                self.confirm = None;
                self.command = Some(command);
                self.send(cx)
            }
            Err(Invalid::Reason) => {
                self.error = Some(text(
                    cx,
                    "반려 사유를 1~500자로 입력하세요.",
                    "Enter a rejection reason of 1 to 500 characters.",
                ))
            }
            Err(_) => {
                self.error = Some(text(
                    cx,
                    "현재 문서에서 실행할 수 없습니다.",
                    "Action unavailable for this document.",
                ))
            }
        };
        cx.notify();
    }
    fn send(&mut self, cx: &mut Context<Self>) {
        let Some(cmd) = self.command.clone() else {
            return;
        };
        if self.busy {
            return;
        }
        self.busy = true;
        self.error = None;
        let api = self.client.clone();
        native::run(
            cx,
            move || api.post::<ResultId>(&cmd.url, &cmd.body),
            move |this, r, cx| {
                this.busy = false;
                match r {
                    Ok(result) => {
                        let Some(done) = this.command.take() else {
                            return;
                        };
                        if let Some(id) = this.detail_id {
                            this.reasons.remove(&id);
                        }
                        this.notice = Some(done.op);
                        if done.op == Operation::Copy {
                            let dest = if done.url == "/api/requests" {
                                Route::Training
                            } else {
                                Route::PurchaseRequests
                            };
                            this.doc = None;
                            this.detail_id = None;
                            this.load(this.page_no, cx);
                            native::go(dest, Some(result.id.to_string()), cx);
                        } else {
                            this.open(result.id, cx);
                        }
                    }
                    Err(e) => {
                        if e.status()
                            .is_some_and(|code| (400..500).contains(&code) && code != 408)
                        {
                            this.command = None;
                            if matches!(e.status(), Some(401 | 403 | 404 | 409)) {
                                this.doc = None;
                            }
                            if matches!(e.status(), Some(401 | 403)) {
                                this.list = None;
                            }
                        }
                        this.error = Some(e.message());
                    }
                }
                cx.notify();
            },
        );
        cx.notify();
    }
    fn detail_view(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let p = palette(cx);
        let doc = self.doc.as_ref().unwrap();
        let mut panel = div()
            .flex()
            .flex_col()
            .gap_3()
            .p_4()
            .rounded_md()
            .bg(p.panel)
            .border_1()
            .border_color(p.line)
            .child(
                div()
                    .text_sm()
                    .text_color(p.muted)
                    .child(doc.row.receipt.clone()),
            )
            .child(
                div()
                    .text_xl()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(doc.row.title.clone()),
            )
            .child(format!(
                "{}   /   {}   /   {}",
                doc.row.applicant,
                doc.row.organization,
                super::status(&doc.row.status, cx)
            ))
            .child(
                div()
                    .text_sm()
                    .text_color(p.muted)
                    .child(crate::ui::date_time(cx, &doc.row.submitted_at)),
            );
        if let Some(e) = &doc.education {
            panel = panel
                .child(
                    div()
                        .border_t_1()
                        .border_color(p.line)
                        .pt_3()
                        .child(format!(
                            "{}   {}  {}",
                            text(cx, "교육 과정", "Course"),
                            e.course_code,
                            e.course_name
                        )),
                )
                .child(div().text_sm().text_color(p.muted).child(text(
                    cx,
                    "신청 사유",
                    "Reason for request",
                )))
                .child(e.reason.clone());
        }
        if let Some(purchase) = &doc.purchase {
            panel = panel.child(div().text_sm().text_color(p.muted).child(text(
                cx,
                "요청 품목",
                "Requested items",
            )));
            for line in &purchase.lines {
                panel = panel.child(format!(
                    "{}   {}     {} {}",
                    line.code, line.name, line.quantity, line.unit
                ));
            }
            for order in &purchase.orders {
                panel = panel.child(format!(
                    "{}   {} / {}",
                    text(cx, "연결된 발주", "Purchase order"),
                    order.number,
                    order.supplier
                ));
                for l in &order.lines {
                    if let Some(item) = purchase
                        .lines
                        .iter()
                        .find(|i| i.source_line_id.to_string() == l.source_line_id)
                    {
                        panel = panel.child(format!(
                            "{}   {} {}   /   {} {} {}",
                            item.name,
                            l.quantity,
                            item.unit,
                            text(cx, "누적 입고", "Received"),
                            l.received,
                            item.unit
                        ));
                    }
                }
            }
        }
        let rev = doc.policy_version.map_or_else(
            || text(cx, "기존 결재선", "Legacy route"),
            |v| format!("{} v{v}", text(cx, "결재 이력", "Approval history")),
        );
        panel = panel.child(
            div()
                .pt_3()
                .border_t_1()
                .border_color(p.line)
                .font_weight(FontWeight::SEMIBOLD)
                .child(rev),
        );
        for s in &doc.steps {
            let mut line = div().flex().flex_col().gap_1().child(format!(
                "{}   {}   /   {}",
                s.label,
                s.name,
                super::status(&s.status, cx)
            ));
            if let Some(at) = &s.acted_at {
                line = line.child(
                    div()
                        .text_sm()
                        .text_color(p.muted)
                        .child(crate::ui::date_time(cx, at)),
                )
            }
            if let Some(reason) = &s.reason {
                line = line.child(reason.clone())
            }
            panel = panel.child(line);
        }
        let can_decide = doc.allowed_actions.iter().any(|a| a == "decide");
        if can_decide {
            let input = self.reasons.entry(doc.row.id).or_insert_with(|| {
                cx.new(|cx| InputState::new(window, cx).multi_line(true).rows(3))
            });
            panel = panel
                .child(div().text_sm().text_color(p.muted).child(text(
                    cx,
                    "반려 사유 (반려 시 필수)",
                    "Rejection reason (required to reject)",
                )))
                .child(Input::new(input).disabled(self.busy || self.command.is_some()));
        }
        if !self.busy && self.command.is_none() {
            let mut actions = div().flex().flex_wrap().gap_2();
            if let Some(op) = self.confirm {
                actions = actions
                    .child(format!("{}  /  {}", doc.row.receipt, op.title(cx)))
                    .child(button(
                        "confirm-decision",
                        text(cx, "확인", "Confirm"),
                        cx.listener(move |s, _, _, cx| s.start(op, cx)),
                    ))
                    .child(button(
                        "cancel-decision",
                        text(cx, "취소", "Cancel"),
                        cx.listener(|s, _, _, cx| {
                            s.confirm = None;
                            cx.notify()
                        }),
                    ));
            } else {
                for (i, op) in [
                    Operation::Approve,
                    Operation::Reject,
                    Operation::Withdraw,
                    Operation::Copy,
                ]
                .into_iter()
                .enumerate()
                {
                    if doc.allowed_actions.iter().any(|a| a == op.required()) {
                        actions = actions.child(button(
                            ("operation", i),
                            op.title(cx),
                            cx.listener(move |s, _, _, cx| {
                                s.error = None;
                                s.confirm = Some(op);
                                cx.notify()
                            }),
                        ));
                    }
                }
            }
            panel = panel.child(actions);
        }
        panel.into_any_element()
    }
}

impl Render for Documents {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.busy && self.command.is_none() && self.capable() {
            let visit = super::visit(self.route, cx);
            let previous = std::mem::replace(&mut self.visit, visit);
            if let Some(target) = native::take_target(self.route, cx) {
                if let Ok(id) = Uuid::parse_str(&target) {
                    self.open(id, cx)
                }
            } else if visit != previous && visit != 0 {
                if let Some(id) = self.detail_id {
                    self.open(id, cx)
                } else {
                    self.load(self.page_no, cx)
                }
            }
        }
        let p = palette(cx);
        let mut view = div()
            .id("document-work")
            .size_full()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_3()
            .p_4()
            .text_color(p.text);
        if !self.capable() {
            return view.child(text(
                cx,
                "조회 권한이 없습니다.",
                "You do not have permission to view this list.",
            ));
        }
        let mut toolbar = div().flex().items_center().flex_wrap().gap_2();
        if matches!(self.route, Route::Approvals) {
            for (i, (value, ko, en)) in [
                (false, "처리할 건", "Pending"),
                (true, "내가 처리한 건", "Processed"),
            ]
            .into_iter()
            .enumerate()
            {
                let mut tab = button(
                    ("box", i),
                    text(cx, ko, en),
                    cx.listener(move |this, _, _, cx| {
                        if !this.busy && this.command.is_none() && this.processed != value {
                            this.processed = value;
                            this.notice = None;
                            this.load(1, cx)
                        }
                    }),
                );
                if self.processed == value {
                    tab = tab.bg(p.selected).text_color(p.accent)
                }
                toolbar = toolbar.child(tab);
            }
        }
        if !self.busy && self.command.is_none() {
            toolbar = toolbar.child(button(
                "reload-documents",
                text(cx, "새로고침", "Refresh"),
                cx.listener(|s, _, _, cx| match s.detail_id {
                    Some(id) => s.open(id, cx),
                    None => s.load(s.page_no, cx),
                }),
            ));
        }
        view = view.child(toolbar);
        if let Some(op) = self.notice {
            view = view.child(match op {
                Operation::Approve => text(cx, "승인했습니다.", "Approved."),
                Operation::Reject => text(cx, "반려했습니다.", "Rejected."),
                Operation::Withdraw => text(cx, "회수했습니다.", "Withdrawn."),
                Operation::Copy => text(cx, "초안을 만들었습니다.", "Draft created."),
            });
        }
        if let Some(error) = &self.error {
            view = view.child(div().text_color(p.danger).child(error.clone()));
        }
        if self.command.is_some() && !self.busy {
            view = view.child(button(
                "retry-command",
                text(
                    cx,
                    "같은 요청으로 결과 확인",
                    "Check result using the same request",
                ),
                cx.listener(|s, _, _, cx| s.send(cx)),
            ));
        }
        if self.busy {
            view = view.child(div().text_sm().text_color(p.muted).child(text(
                cx,
                "처리 중...",
                "Loading...",
            )));
        }
        if self.detail_id.is_some() {
            if !self.busy && self.command.is_none() {
                view = view.child(div().flex().gap_2().child(button(
                    "list",
                    text(cx, "목록으로", "Back to list"),
                    cx.listener(|s, _, _, cx| {
                        s.doc = None;
                        s.detail_id = None;
                        s.confirm = None;
                        s.error = None;
                        cx.notify()
                    }),
                )));
            }
            if self.doc.is_some() {
                view = view.child(self.detail_view(window, cx));
            }
            return view;
        }
        if let Some(list) = &self.list {
            if list.rows.is_empty() {
                view = view.child(text(
                    cx,
                    "이 목록에 문서가 없습니다.",
                    "No documents in this list.",
                ));
            }
            for (i, row) in list.rows.iter().enumerate() {
                let id = row.id;
                let context = format!(
                    "{}   /   {}   /   {}   /   {}",
                    if row.kind == "education" {
                        text(cx, "교육", "Training")
                    } else {
                        text(cx, "구매", "Purchasing")
                    },
                    row.applicant,
                    row.organization,
                    row.current_step
                        .clone()
                        .unwrap_or_else(|| super::status(&row.status, cx))
                );
                view = view.child(
                    div()
                        .id(("document", i))
                        .tab_index(0)
                        .min_h(crate::ui::row_height(cx))
                        .focus(|d| d.bg(p.selected).border_color(p.accent))
                        .cursor_pointer()
                        .flex_shrink_0()
                        .px_3()
                        .py_1()
                        .border_b_1()
                        .border_color(p.line)
                        .hover(|d| d.bg(p.selected))
                        .on_click(cx.listener(move |s, _, _, cx| s.open(id, cx)))
                        .child(
                            div()
                                .flex()
                                .justify_between()
                                .gap_2()
                                .child(
                                    div()
                                        .min_w_0()
                                        .flex_1()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child(row.title.clone()),
                                )
                                .child(
                                    div()
                                        .text_sm()
                                        .text_color(p.muted)
                                        .child(row.receipt.clone()),
                                ),
                        )
                        .child(div().text_sm().text_color(p.muted).child(context)),
                );
            }
            if self.page_no > 1 || list.has_next {
                let mut pg = div().flex().gap_2().items_center();
                if self.page_no > 1 {
                    pg = pg.child(button(
                        "prev",
                        text(cx, "이전", "Previous"),
                        cx.listener(|s, _, _, cx| s.load(s.page_no - 1, cx)),
                    ))
                }
                pg = pg.child(self.page_no.to_string());
                if list.has_next {
                    pg = pg.child(button(
                        "next",
                        text(cx, "다음", "Next"),
                        cx.listener(|s, _, _, cx| s.load(s.page_no + 1, cx)),
                    ))
                }
                view = view.child(pg);
            }
        }
        view
    }
}
#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::api::{Api, local_origin};
    use std::ops::Deref;

    fn sample() -> Doc {
        serde_json::from_value(json!({
            "id":Uuid::new_v4(),"receipt":"AX-TEST","title":"Training","applicant":"Test",
            "organization":"Test org","submittedAt":"2026-11-29T00:00:00Z","currentStep":"Manager","status":"PENDING","kind":"education",
            "rowVersion":2,"policyVersion":1,"allowedActions":["decide"],"steps":[],
            "education":{"courseId":"ED1","courseCode":"ED1","courseName":"Course","reason":"Test reason"}
        })).unwrap()
    }
    #[test]
    fn decision_only_uses_server_actions_and_requires_nonempty_utf16_limited_reason() {
        let doc = sample();
        assert!(matches!(
            doc.prepare(Operation::Withdraw, ""),
            Err(Invalid::NotAllowed)
        ));
        assert!(matches!(
            doc.prepare(Operation::Copy, ""),
            Err(Invalid::NotAllowed)
        ));
        assert!(matches!(
            doc.prepare(Operation::Reject, "  "),
            Err(Invalid::Reason)
        ));
        assert!(matches!(
            doc.prepare(Operation::Reject, &"🌐".repeat(251)),
            Err(Invalid::Reason)
        ));
        let cmd = doc.prepare(Operation::Reject, " 확인 필요 ").ok().unwrap();
        assert_eq!(cmd.body["rowVersion"], 2);
        assert_eq!(cmd.body["reason"], "확인 필요");
        assert_eq!(cmd.body["decision"], "REJECTED");
        assert_eq!(cmd.clone().body["requestId"], cmd.body["requestId"]);
        let approve = doc
            .prepare(Operation::Approve, "private input")
            .ok()
            .unwrap();
        assert!(!approve.body.as_object().unwrap().contains_key("reason"));
    }
    #[test]
    fn cloned_command_reuses_purchase_draft_row_ids_and_request_id() {
        let mut doc = sample();
        doc.education = None;
        doc.row.kind = "purchase".into();
        doc.allowed_actions = vec!["copy".into()];
        let id = Uuid::new_v4();
        doc.purchase = Some(Purchase {
            orders: vec![],
            lines: vec![Line {
                id,
                source_line_id: Uuid::new_v4(),
                code: "IT1".into(),
                name: "Notebook".into(),
                unit: "EA".into(),
                quantity: 2,
            }],
        });
        let c = doc.prepare(Operation::Copy, "").ok().unwrap();
        assert_eq!(c.url, "/api/purchase-requests");
        assert_eq!(c.body["lines"][0]["itemId"], json!(id));
        assert_eq!(c.body["lines"][0]["quantity"], 2);
        assert_eq!(c.clone().body, c.body);
    }
    pub(in crate::workflow) struct Account(Client);
    impl Deref for Account {
        type Target = Client;
        fn deref(&self) -> &Client {
            &self.0
        }
    }
    impl Drop for Account {
        fn drop(&mut self) {
            let _ = self.0.api.logout(&self.0.session);
        }
    }
    pub(in crate::workflow) fn account(name: &str) -> Account {
        assert_eq!(
            std::env::var("AX_APPROVALS_PROFILE").as_deref(),
            Ok("benchmark")
        );
        assert_eq!(
            local_origin(),
            "http://localhost:3197",
            "Use only the isolated fixture web"
        );
        let api = Api::new();
        let s = api
            .login(
                name,
                &std::env::var("LOCAL_FIXTURE_PASSWORD").expect("fixture password"),
            )
            .unwrap();
        Account(Client::connect(api, s).unwrap())
    }
    fn submit(author: &Account) -> Uuid {
        let inbox = author.get::<Value>("/api/requests").unwrap();
        let course = inbox["courses"].as_array().unwrap().first().unwrap()["id"].clone();
        let draft=author.post::<Value>("/api/requests",&json!({"requestId":Uuid::new_v4(),"courseId":course,"reason":"GPUI isolated approval test"})).unwrap();
        let id = Uuid::parse_str(draft["id"].as_str().unwrap()).unwrap();
        let rev = author
            .get::<Value>(&format!("/api/requests/{id}/review"))
            .unwrap();
        author.post::<ResultId>(&format!("/api/requests/{id}/submit"),&json!({"requestId":Uuid::new_v4(),"rowVersion":rev["rowVersion"],"reviewToken":rev["reviewToken"]})).unwrap().id
    }
    #[test]
    #[ignore = "isolated fixture on localhost:3197 only"]
    fn submit_approve_reject_copy_and_withdraw_against_real_service() {
        let applicant = account("hr-admin");
        let manager = account("org-manager");
        let reviewer = account("education-reviewer");
        let id = submit(&applicant);
        let url = format!("/api/approvals/{id}");
        let pending = manager
            .get::<Page>("/api/approvals?box=pending&page=1")
            .unwrap();
        assert!(pending.rows.iter().any(|r| r.id == id));
        match reviewer.get::<Doc>(&url) {
            Err(e) => assert!(matches!(e.status(), Some(403 | 404))),
            Ok(_) => panic!("premature access"),
        }
        let doc = manager.get::<Doc>(&url).unwrap();
        let approve = doc.prepare(Operation::Approve, "").ok().unwrap();
        let first = manager.post::<Value>(&approve.url, &approve.body).unwrap();
        let replay = manager.post::<Value>(&approve.url, &approve.body).unwrap();
        assert_eq!(first, replay);
        assert_eq!(first["status"], "PENDING");
        let reviewed = reviewer.get::<Doc>(&url).unwrap();
        let reject = reviewed
            .prepare(Operation::Reject, "가상 반려 사유")
            .ok()
            .unwrap();
        let rejected = reviewer.post::<Value>(&reject.url, &reject.body).unwrap();
        assert_eq!(rejected["status"], "REJECTED");
        assert!(
            reviewer
                .get::<Page>("/api/approvals?box=processed&page=1")
                .unwrap()
                .rows
                .iter()
                .any(|r| r.id == id)
        );
        let source = applicant.get::<Doc>(&url).unwrap();
        assert_eq!(
            source.steps.last().unwrap().reason.as_deref(),
            Some("가상 반려 사유")
        );
        let copy = source.prepare(Operation::Copy, "").ok().unwrap();
        let draft = applicant.post::<ResultId>(&copy.url, &copy.body).unwrap();
        assert_eq!(
            applicant
                .post::<ResultId>(&copy.url, &copy.body)
                .unwrap()
                .id,
            draft.id
        );
        assert_eq!(
            applicant
                .get::<Value>(&format!("/api/requests/{}", draft.id))
                .unwrap()["reason"],
            "GPUI isolated approval test"
        );
        let second = submit(&applicant);
        let second_doc = applicant
            .get::<Doc>(&format!("/api/approvals/{second}"))
            .unwrap();
        let withdraw = second_doc.prepare(Operation::Withdraw, "").ok().unwrap();
        assert_eq!(
            applicant
                .post::<Value>(&withdraw.url, &withdraw.body)
                .unwrap()["status"],
            "WITHDRAWN"
        );
        assert!(
            applicant
                .get::<Page>("/api/approvals?box=mine&page=1")
                .unwrap()
                .rows
                .iter()
                .any(|r| r.id == second)
        );
        let audits = applicant.get::<Value>("/api/audit?limit=100").unwrap();
        assert!(
            audits["rows"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["action"] == "approval.decision" && r["outcome"] == "SUCCESS")
        );
        match reviewer.get::<Value>("/api/audit?limit=100") {
            Err(e) => assert_eq!(e.status(), Some(403)),
            Ok(_) => panic!("audit leaked"),
        }
    }
}
