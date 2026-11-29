use crate::{
    native::{self, Client},
    ui::{button, palette, text},
};
use gpui::{Context, Render, Window, div, prelude::*, px};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    id: String,
    occurred_at: String,
    action: String,
    outcome: String,
    changed_fields: Option<Vec<String>>,
    actor_id: Option<String>,
    source: String,
}
#[derive(Deserialize)]
struct Events {
    rows: Vec<Event>,
}
pub struct Audit {
    client: Client,
    rows: Vec<Event>,
    selected: Option<String>,
    busy: bool,
    visit: u64,
    error: Option<String>,
}
impl Audit {
    pub fn new(client: Client, cx: &mut Context<Self>) -> Self {
        let mut page = Self {
            client,
            rows: Vec::new(),
            selected: None,
            busy: false,
            visit: super::visit(native::Route::Audit, cx),
            error: None,
        };
        page.reload(cx);
        page
    }
    fn reload(&mut self, cx: &mut Context<Self>) {
        if self.busy || !self.client.can("audit.read") {
            return;
        }
        self.rows.clear();
        self.selected = None;
        self.error = None;
        self.busy = true;
        let api = self.client.clone();
        native::run(
            cx,
            move || api.get::<Events>("/api/audit?limit=100"),
            |this, result, cx| {
                this.busy = false;
                match result {
                    Ok(data) => this.rows = data.rows.into_iter().take(100).collect(),
                    Err(e) => this.error = Some(e.message()),
                }
                cx.notify();
            },
        );
    }
}
impl Render for Audit {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let visit = super::visit(native::Route::Audit, cx);
        if !self.busy && visit != 0 && visit != self.visit {
            self.visit = visit;
            self.reload(cx);
        }
        let p = palette(cx);
        let mut content = div()
            .id("audit-content")
            .size_full()
            .overflow_y_scroll()
            .p_4()
            .flex()
            .flex_col()
            .gap_2()
            .text_color(p.text);
        if !self.client.can("audit.read") {
            return content.child(text(
                cx,
                "감사 기록 조회 권한이 없습니다.",
                "Audit access denied.",
            ));
        }
        let mut head = div().flex().items_center().justify_between().child(
            div().text_sm().text_color(p.muted).child(text(
                cx,
                "최근 기록 최대 100건",
                "Latest 100 events",
            )),
        );
        if !self.busy {
            head = head.child(button(
                "reload-audit",
                text(cx, "새로고침", "Refresh"),
                cx.listener(|s, _, _, cx| s.reload(cx)),
            ))
        }
        content = content.child(head);
        if self.busy {
            return content.child(text(cx, "불러오는 중...", "Loading..."));
        }
        if let Some(e) = &self.error {
            return content.child(div().text_color(p.danger).child(e.clone()));
        }
        if self.rows.is_empty() {
            return content.child(text(cx, "표시할 감사 기록이 없습니다.", "No audit events."));
        }
        content = content.child(
            div()
                .flex()
                .gap_3()
                .border_b_1()
                .border_color(p.line)
                .text_sm()
                .text_color(p.muted)
                .py_2()
                .child(div().w(px(175.)).child(text(cx, "발생 시각", "Time")))
                .child(div().flex_1().child(text(cx, "작업", "Action")))
                .child(div().w(px(90.)).child(text(cx, "결과", "Result"))),
        );
        for (i, e) in self.rows.iter().enumerate() {
            let id = e.id.clone();
            let selected = self.selected.as_ref() == Some(&id);
            content = content.child(
                div()
                    .id(("audit-event", i))
                    .tab_index(0)
                    .min_h(crate::ui::row_height(cx))
                    .focus(|d| d.bg(p.selected).border_color(p.accent))
                    .cursor_pointer()
                    .flex_shrink_0()
                    .py_2()
                    .border_b_1()
                    .border_color(p.line)
                    .hover(|d| d.bg(p.selected))
                    .on_click(cx.listener(move |s, _, _, cx| {
                        s.selected = (!selected).then(|| id.clone());
                        cx.notify()
                    }))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_3()
                            .child(
                                div()
                                    .w(px(175.))
                                    .text_sm()
                                    .child(crate::ui::date_time(cx, &e.occurred_at)),
                            )
                            .child(div().flex_1().min_w_0().child(e.action.clone()))
                            .child(div().w(px(90.)).text_sm().child(e.outcome.clone())),
                    )
                    .when(selected, |d| {
                        d.child(
                            div()
                                .flex()
                                .flex_col()
                                .gap_1()
                                .bg(p.panel)
                                .p_3()
                                .child(format!(
                                    "{}   {}",
                                    text(cx, "변경 항목", "Changed fields"),
                                    e.changed_fields
                                        .as_ref()
                                        .filter(|v| !v.is_empty())
                                        .map(|v| v.join(", "))
                                        .unwrap_or_else(|| text(cx, "없음", "None"))
                                ))
                                .child(format!(
                                    "{}   {}",
                                    text(cx, "처리 주체", "Actor"),
                                    e.actor_id.clone().unwrap_or_else(|| text(
                                        cx,
                                        "시스템",
                                        "System"
                                    ))
                                ))
                                .child(format!("{}   {}", text(cx, "출처", "Source"), e.source)),
                        )
                    }),
            );
        }
        content
    }
}
