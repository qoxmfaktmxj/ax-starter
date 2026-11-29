#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
use isu_approvals::{api, vault};

use api::{Api, Detail, Failure, Page, Session};
use gpui::{
    App, Application, Bounds, Context, FocusHandle, KeyDownEvent, SharedString, TitlebarOptions,
    Window, WindowBounds, WindowOptions, div, prelude::*, px, rgb, size,
};

const TITLE: &str = "ISU 그룹웨어 | 내 결재함";
enum Reply {
    Login(Option<Session>),
    List(Page, u32),
    Document(Detail),
    Logout,
}
struct Inbox {
    api: Api,
    session: Option<Session>,
    list: Option<Page>,
    page: u32,
    cursor: usize,
    document: Option<Detail>,
    busy: bool,
    notice: String,
    focus: FocusHandle,
}
impl Inbox {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        window.focus(&focus);
        let (session, notice) = match vault::Store::Approvals.read() {
            Ok(s) => (s, String::new()),
            Err(e) => (None, e),
        };
        let mut app = Self {
            api: Api::new(),
            session,
            list: None,
            page: 1,
            cursor: 0,
            document: None,
            busy: false,
            notice,
            focus,
        };
        if app.session.is_some() {
            app.reload(1, cx)
        }
        app
    }
    fn request(
        &mut self,
        cx: &mut Context<Self>,
        f: impl FnOnce() -> Result<Reply, Failure> + Send + 'static,
    ) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.notice.clear();
        cx.notify();
        let task = cx.background_executor().spawn(async move { f() });
        cx.spawn(async move |weak, cx| {
            let reply = task.await;
            let _ = weak.update(cx, |this, cx| {
                this.busy = false;
                match reply {
                    Ok(Reply::Login(Some(s))) => {
                        this.session = Some(s);
                        this.reload(1, cx);
                    }
                    Ok(Reply::Login(None)) => {}
                    Ok(Reply::List(data, page)) => {
                        this.list = Some(data);
                        this.page = page;
                        this.cursor = 0;
                        this.document = None;
                    }
                    Ok(Reply::Document(doc)) => this.document = Some(doc),
                    Ok(Reply::Logout) | Err(Failure::Expired) => {
                        this.session = None;
                        this.list = None;
                        this.document = None;
                        this.notice = vault::Store::Approvals.clear().err().unwrap_or_default();
                    }
                    Err(Failure::Denied) => {
                        this.list = None;
                        this.document = None;
                        this.notice = "현재 계정에 조회 권한이 없습니다.".into();
                    }
                    Err(error) => this.notice = error.message(),
                }
                cx.notify()
            });
        })
        .detach();
    }
    fn login(&mut self, cx: &mut Context<Self>) {
        let api = self.api.clone();
        self.request(cx, move || {
            let Some((u, p)) = vault::Store::Approvals.prompt().map_err(Failure::Other)? else {
                return Ok(Reply::Login(None));
            };
            let s = api.login(&u, &p)?;
            vault::Store::Approvals.save(&s).map_err(Failure::Other)?;
            Ok(Reply::Login(Some(s)))
        })
    }
    fn logout(&mut self, cx: &mut Context<Self>) {
        let Some(session) = self.session.clone() else {
            return;
        };
        let api = self.api.clone();
        self.request(cx, move || {
            api.logout(&session)?;
            Ok(Reply::Logout)
        })
    }
    fn reload(&mut self, page: u32, cx: &mut Context<Self>) {
        let Some(s) = self.session.clone() else {
            return;
        };
        let api = self.api.clone();
        self.document = None;
        self.list = None;
        self.request(cx, move || Ok(Reply::List(api.list(&s, page)?, page)))
    }
    fn open(&mut self, index: usize, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let Some(row) = self.list.as_ref().and_then(|l| l.rows.get(index)) else {
            return;
        };
        let Some(s) = self.session.clone() else {
            return;
        };
        let id = row.id.clone();
        let api = self.api.clone();
        self.cursor = index;
        self.document = None;
        self.request(cx, move || Ok(Reply::Document(api.detail(&s, &id)?)))
    }
    fn key(&mut self, e: &KeyDownEvent, _: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let count = self.list.as_ref().map_or(0, |l| l.rows.len());
        match e.keystroke.key.as_str() {
            "enter" if self.session.is_none() => self.login(cx),
            "enter" => self.open(self.cursor, cx),
            "up" => self.cursor = self.cursor.saturating_sub(1),
            "down" => self.cursor = (self.cursor + 1).min(count.saturating_sub(1)),
            "escape" => self.document = None,
            "f5" => self.reload(self.page, cx),
            _ => return,
        }
        cx.notify()
    }
}
fn label(status: &str) -> &str {
    match status {
        "PENDING" => "결재 대기",
        "APPROVED" => "승인",
        "REJECTED" => "반려",
        "WITHDRAWN" => "회수",
        "WAITING" => "차례 전",
        "SKIPPED" => "종료",
        s => s,
    }
}
fn action(
    id: &'static str,
    text: &'static str,
    cx: &Context<Inbox>,
    f: impl Fn(&mut Inbox, &mut Context<Inbox>) + 'static,
) -> impl IntoElement {
    div()
        .id(id)
        .px_3()
        .py_1()
        .border_1()
        .border_color(rgb(0xbdbdbd))
        .rounded_sm()
        .cursor_pointer()
        .hover(|s| s.bg(rgb(0xf0f0f0)))
        .on_click(cx.listener(move |this, _, _, cx| {
            if !this.busy {
                f(this, cx)
            }
        }))
        .child(text)
}
impl Render for Inbox {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let mut header = div()
            .flex()
            .items_center()
            .justify_between()
            .border_b_1()
            .border_color(rgb(0xd8d8d8))
            .pb_3()
            .child(div().text_xl().child("내 결재함"));
        if let Some(s) = &self.session {
            header = header.child(
                div()
                    .flex()
                    .items_center()
                    .gap_3()
                    .child(s.username.clone())
                    .child(action("refresh", "새로고침", cx, |this, cx| {
                        this.reload(this.page, cx)
                    }))
                    .child(action("logout", "로그아웃", cx, Inbox::logout)),
            );
        }
        let mut body = div()
            .id("body")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_2()
            .pt_3();
        if self.session.is_none() {
            body = body
                .child("그룹웨어 계정으로 로그인하세요.")
                .child(
                    div()
                        .flex()
                        .child(action("login", "로그인", cx, Inbox::login)),
                );
        } else if let Some(doc) = &self.document {
            body = body
                .child(
                    div()
                        .flex()
                        .child(action("back", "목록으로", cx, |this, cx| {
                            this.document = None;
                            cx.notify()
                        })),
                )
                .child(div().pt_2().text_xl().child(doc.row.title.clone()))
                .child(format!(
                    "접수번호  {}     상태  {}",
                    doc.row.receipt,
                    label(&doc.row.status)
                ))
                .child(format!(
                    "신청자  {}   /   {}",
                    doc.row.applicant, doc.row.organization
                ));
            if let Some(ed) = &doc.education {
                body = body
                    .child(format!(
                        "교육 과정  {}   {}",
                        ed.course_code, ed.course_name
                    ))
                    .child(div().pt_2().child("신청 사유"))
                    .child(ed.reason.clone());
            }
            if let Some(po) = &doc.purchase {
                body = body.child(div().pt_2().child("요청 품목"));
                for l in &po.lines {
                    body = body.child(format!(
                        "{}   {}   /   {}{}",
                        l.code, l.name, l.quantity, l.unit
                    ));
                }
                for order in &po.orders {
                    body = body.child(format!("발주 {}   /   {}", order.number, order.supplier));
                    for line in &order.lines {
                        if let Some(item) = po
                            .lines
                            .iter()
                            .find(|item| item.source_line_id == line.source_line_id)
                        {
                            body = body.child(format!(
                                "{}   {}{}   /   누적 입고 {}{}",
                                item.name, line.quantity, item.unit, line.received, item.unit
                            ));
                        }
                    }
                }
            }
            body = body.child(
                div()
                    .pt_3()
                    .border_t_1()
                    .border_color(rgb(0xd8d8d8))
                    .child("결재 이력"),
            );
            for step in &doc.steps {
                body = body.child(format!(
                    "{}   {}   /   {}",
                    step.label,
                    step.name,
                    label(&step.status)
                ));
                if let Some(note) = &step.reason {
                    body = body.child(note.clone())
                }
            }
        } else if let Some(list) = &self.list {
            body = body.child("처리할 건");
            for (i, row) in list.rows.iter().enumerate() {
                body = body.child(
                    div()
                        .id(("approval", i))
                        .px_3()
                        .py_2()
                        .flex_shrink_0()
                        .border_b_1()
                        .border_color(rgb(0xdfdfdf))
                        .when(i == self.cursor, |d| d.bg(rgb(0xf4f4f4)))
                        .cursor_pointer()
                        .hover(|d| d.bg(rgb(0xeaeaea)))
                        .on_click(cx.listener(move |this, _, _, cx| this.open(i, cx)))
                        .child(row.title.clone())
                        .child(div().text_sm().child(format!(
                            "{}   /   {}   /   {}   /   {}",
                            row.receipt,
                            row.applicant,
                            row.organization,
                            row.current_step.as_deref().unwrap_or(label(&row.status))
                        ))),
                );
            }
            if list.rows.is_empty() {
                body = body.child("현재 처리할 결재가 없습니다.")
            }
            if self.page > 1 || list.has_next {
                let mut pager = div().flex().gap_3().child(format!("{}쪽", self.page));
                if self.page > 1 {
                    pager = pager.child(action("prev", "이전", cx, |this, cx| {
                        this.reload(this.page - 1, cx)
                    }))
                }
                if list.has_next {
                    pager = pager.child(action("next", "다음", cx, |this, cx| {
                        this.reload(this.page + 1, cx)
                    }))
                }
                body = body.child(pager);
            }
        }
        if self.busy {
            body = body.child("불러오는 중...")
        }
        if !self.notice.is_empty() {
            body = body.child(self.notice.clone())
        }
        div()
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::key))
            .size_full()
            .flex()
            .flex_col()
            .p_5()
            .bg(rgb(0xffffff))
            .text_color(rgb(0x111111))
            .font_family("Malgun Gothic")
            .text_base()
            .child(header)
            .child(body)
    }
}
fn main() {
    Application::new().run(|cx: &mut App| {
        cx.on_window_closed(|cx| {
            if cx.windows().is_empty() {
                cx.quit()
            }
        })
        .detach();
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::centered(
                None,
                size(px(900.), px(640.)),
                cx,
            ))),
            window_min_size: Some(size(px(540.), px(360.))),
            titlebar: Some(TitlebarOptions {
                title: Some(SharedString::from(TITLE)),
                ..Default::default()
            }),
            ..Default::default()
        };
        cx.open_window(options, |win, cx| cx.new(|cx| Inbox::new(win, cx)))
            .expect("Could not open the GPUI window");
        cx.activate(true);
    })
}
