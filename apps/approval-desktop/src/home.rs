use crate::{
    native::{self, Client, Route},
    routes::Area,
    ui::{button, date_time, palette, row_height, text},
};
use gpui::{prelude::*, *};
use serde::Deserialize;

#[derive(Default, Deserialize)]
struct Sections {
    education: bool,
    organization: bool,
    approvals: bool,
}
#[derive(Deserialize)]
struct Named {
    name: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Draft {
    id: String,
    course: Option<Named>,
    updated_at: Option<String>,
}
#[derive(Deserialize)]
struct Pending {
    id: String,
    receipt: String,
    title: String,
}
#[derive(Deserialize)]
struct Org {
    organization: Option<Named>,
    manager: Option<Named>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Overview {
    initial_mode: String,
    latest_draft: Option<Draft>,
    pending_approvals: Vec<Pending>,
    organization: Org,
    failed: Sections,
}
impl Overview {
    fn approvals_before_training(&self) -> bool {
        !self.pending_approvals.is_empty() && self.latest_draft.is_none()
    }
}
pub struct Home {
    client: Client,
    data: Option<Overview>,
    error: Option<String>,
    loading: bool,
}
pub fn view(client: Client, cx: &mut App) -> AnyView {
    cx.new(|cx| {
        let mut this = Home {
            client,
            data: None,
            error: None,
            loading: false,
        };
        this.load(cx);
        this
    })
    .into()
}
impl Home {
    fn load(&mut self, cx: &mut Context<Self>) {
        if self.loading {
            return;
        }
        self.loading = true;
        self.error = None;
        let c = self.client.clone();
        native::run(
            cx,
            move || c.get::<Overview>("/api/home"),
            |this, r, cx| {
                this.loading = false;
                match r {
                    Ok(data) => this.data = Some(data),
                    Err(e) => {
                        this.data = None;
                        this.error = Some(e.message())
                    }
                };
                cx.notify()
            },
        );
        cx.notify();
    }
    fn mode(&mut self, mode: &'static str, cx: &mut Context<Self>) {
        if self.loading || self.data.as_ref().is_none_or(|v| v.initial_mode == mode) {
            return;
        }
        self.loading = true;
        self.error = None;
        let c = self.client.clone();
        native::run(
            cx,
            move || c.put::<serde_json::Value>("/api/home/mode", &serde_json::json!({"mode":mode})),
            move |this, result, cx| {
                this.loading = false;
                match result {
                    Ok(_) => {
                        if let Some(d) = &mut this.data {
                            d.initial_mode = mode.into()
                        }
                    }
                    Err(e) => this.error = Some(e.message()),
                };
                cx.notify()
            },
        );
        cx.notify();
    }
}
fn jump(
    id: impl Into<ElementId>,
    title: String,
    route: Route,
    target: Option<String>,
) -> Stateful<Div> {
    button(id, title, move |_, _, cx| {
        native::go(route, target.clone(), cx)
    })
}
fn section(title: String, cx: &App) -> Div {
    div()
        .flex()
        .flex_col()
        .min_w_0()
        .gap_3()
        .pt_4()
        .border_t_1()
        .border_color(palette(cx).line)
        .child(
            div()
                .font_weight(FontWeight::SEMIBOLD)
                .text_size(px(18.))
                .child(title),
        )
}
fn link_row(
    id: impl Into<ElementId>,
    label: String,
    meta: Option<String>,
    route: Route,
    target: Option<String>,
    cx: &App,
) -> Stateful<Div> {
    let p = palette(cx);
    div()
        .id(id)
        .tab_index(0)
        .min_h(row_height(cx))
        .py_1()
        .px_1()
        .flex()
        .items_center()
        .justify_between()
        .gap_2()
        .cursor_pointer()
        .border_b_1()
        .border_color(p.line)
        .hover(|s| s.bg(p.selected))
        .focus(|s| s.border_color(p.accent).bg(p.selected))
        .on_click(move |_, _, cx| native::go(route, target.clone(), cx))
        .child(
            div()
                .min_w_0()
                .flex_1()
                .font_weight(FontWeight::MEDIUM)
                .child(label),
        )
        .children(meta.map(|m| {
            div()
                .flex_shrink_0()
                .text_size(px(13.))
                .text_color(p.muted)
                .child(m)
        }))
}

impl Home {
    fn education(&self, d: &Overview, primary: bool, cx: &Context<Self>) -> Div {
        let p = palette(cx);
        let mut panel = section(text(cx, "교육 신청", "Training request"), cx);
        if d.failed.education {
            return panel.child(text(
                cx,
                "초안을 조회하지 못했습니다.",
                "Could not load drafts.",
            ));
        }
        let (id, title, target) = match &d.latest_draft {
            Some(draft) => {
                panel = panel.child(
                    div().text_size(px(17.)).child(
                        draft
                            .course
                            .as_ref()
                            .map(|v| v.name.clone())
                            .unwrap_or_else(|| text(cx, "과정 미선택", "No course selected")),
                    ),
                );
                if let Some(updated) = &draft.updated_at {
                    panel =
                        panel.child(div().text_color(p.muted).text_size(px(13.)).child(format!(
                            "{}  {}",
                            text(cx, "최근 저장", "Last saved"),
                            date_time(cx, updated)
                        )));
                }
                (
                    "draft",
                    text(cx, "이어서 작성", "Continue editing"),
                    draft.id.clone(),
                )
            }
            None => {
                panel = panel.child(text(
                    cx,
                    "작성 중인 신청이 없습니다.",
                    "No draft in progress.",
                ));
                (
                    "new-draft",
                    text(cx, "새 교육 신청", "New training request"),
                    "new".to_owned(),
                )
            }
        };
        panel.child(
            div()
                .flex()
                .flex_wrap()
                .items_center()
                .gap_2()
                .child(
                    jump(id, title, Route::Training, Some(target)).when(primary, |b| {
                        b.bg(p.text)
                            .text_color(p.bg)
                            .border_color(p.text)
                            .hover(|s| s.bg(p.text.opacity(0.86)))
                    }),
                )
                .child(
                    jump(
                        "all-drafts",
                        text(cx, "내 신청함 전체", "All my requests"),
                        Route::Training,
                        None,
                    )
                    .border_0()
                    .underline(),
                ),
        )
    }
    fn approvals(&self, d: &Overview, cx: &Context<Self>) -> Div {
        let mut panel = section(text(cx, "내 결재함", "My approvals"), cx);
        if d.failed.approvals {
            panel = panel.child(text(
                cx,
                "결재 목록을 조회하지 못했습니다.",
                "Could not load approvals.",
            ));
        } else if d.pending_approvals.is_empty() {
            panel = panel.child(text(
                cx,
                "현재 처리할 결재가 없습니다.",
                "No approvals are waiting for you.",
            ));
        } else {
            let mut rows = div().flex().flex_col();
            for (i, item) in d.pending_approvals.iter().enumerate() {
                rows = rows.child(link_row(
                    ("pending", i),
                    item.title.clone(),
                    Some(item.receipt.clone()),
                    Route::Approvals,
                    Some(item.id.clone()),
                    cx,
                ));
            }
            panel = panel.child(rows);
        }
        panel.child(
            div().flex().child(
                jump(
                    "open-approvals",
                    text(cx, "처리할 건 열기", "Open pending approvals"),
                    Route::Approvals,
                    None,
                )
                .border_0()
                .px_1()
                .underline(),
            ),
        )
    }
    fn organization(&self, d: &Overview, cx: &Context<Self>) -> Div {
        let mut panel = section(text(cx, "내 소속", "My organization"), cx);
        if d.failed.organization {
            panel = panel.child(text(
                cx,
                "소속 정보를 조회하지 못했습니다.",
                "Could not load organization.",
            ))
        } else if let Some(org) = &d.organization.organization {
            let fact = |k: String, v: String| {
                div()
                    .flex()
                    .items_start()
                    .gap_3()
                    .child(
                        div()
                            .w(px(96.))
                            .flex_shrink_0()
                            .text_color(palette(cx).muted)
                            .child(k),
                    )
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .font_weight(FontWeight::MEDIUM)
                            .child(v),
                    )
            };
            panel = panel
                .child(fact(
                    text(cx, "소속 조직", "Organization"),
                    org.name.clone(),
                ))
                .child(fact(
                    text(cx, "조직 책임자", "Manager"),
                    d.organization
                        .manager
                        .as_ref()
                        .map(|m| m.name.clone())
                        .unwrap_or_else(|| text(cx, "공석", "Vacant")),
                ));
        } else {
            panel = panel.child(text(cx, "소속 조직이 없습니다.", "No linked organization."))
        }
        panel.child(
            div().flex().child(
                jump(
                    "my-profile",
                    text(cx, "내 인사정보", "My HR profile"),
                    Route::Profile,
                    None,
                )
                .border_0()
                .px_1()
                .underline(),
            ),
        )
    }
    fn shortcuts(&self, cx: &Context<Self>) -> Div {
        let mut panel = section(text(cx, "업무 바로가기", "Shortcuts"), cx);
        for area in Area::ALL {
            let links: Vec<_> = Route::ALL
                .iter()
                .copied()
                .filter(|route| {
                    route.area() == area
                        && !matches!(route, Route::Home | Route::Settings | Route::Design)
                        && route.allowed(&self.client)
                })
                .collect();
            if links.is_empty() {
                continue;
            }
            let (ko, en) = area.name();
            let mut group = div().flex().flex_col().gap_1().child(
                div()
                    .pt_1()
                    .text_size(px(13.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(text(cx, ko, en)),
            );
            for route in links {
                let (ko, en) = route.name();
                group = group.child(link_row(
                    SharedString::from(format!("home-{}", en)),
                    text(cx, ko, en),
                    None,
                    route,
                    None,
                    cx,
                ));
            }
            panel = panel.child(group)
        }
        panel
    }
}
impl Render for Home {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = palette(cx);
        let mut body = div()
            .id("home-content")
            .size_full()
            .min_w_0()
            .min_h_0()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_5();
        let mut modes = div().flex().flex_wrap().gap_1();
        for (id, ko, en) in [("work", "내 업무", "My work"), ("portal", "포털", "Portal")] {
            let active = self.data.as_ref().is_some_and(|d| d.initial_mode == id);
            modes = modes.child(
                button(
                    id,
                    text(cx, ko, en),
                    cx.listener(move |this, _, _, cx| this.mode(id, cx)),
                )
                .border_0()
                .when(active, |s| {
                    s.bg(p.text)
                        .text_color(p.bg)
                        .font_weight(FontWeight::SEMIBOLD)
                        .hover(|s| s.bg(p.text))
                }),
            );
        }
        body = body.child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .child(modes)
                .child(button(
                    "home-refresh",
                    text(cx, "새로고침", "Refresh"),
                    cx.listener(|this, _, _, cx| this.load(cx)),
                )),
        );
        if let Some(e) = &self.error {
            body = body.child(div().text_color(p.danger).child(e.clone()));
        }
        if self.loading {
            body = body.child(div().text_color(p.muted).child(text(
                cx,
                "불러오는 중...",
                "Loading...",
            )));
        }
        let Some(data) = &self.data else { return body };
        let can_train = self.client.can("education.draft");
        let can_approve = self.client.can("approval.decide");
        let has_org = self.client.can("emp.read");
        let portal = data.initial_mode == "portal" || (!can_train && !can_approve);
        let approvals_first = can_approve && data.approvals_before_training();
        let first = if portal {
            self.shortcuts(cx)
        } else if approvals_first || !can_train {
            self.approvals(data, cx)
        } else {
            self.education(data, true, cx)
        };
        let both_workflows = !portal && can_train && can_approve;
        if !(has_org || both_workflows) {
            return body.child(first);
        }
        let mut secondary = div().flex().min_w_0().flex_col().gap_5();
        if both_workflows {
            secondary = secondary.child(if approvals_first {
                self.education(data, false, cx)
            } else {
                self.approvals(data, cx)
            });
        }
        if has_org {
            secondary = secondary.child(self.organization(data, cx));
        }
        if window.viewport_size().width >= px(1060.) {
            body.child(
                div()
                    .flex()
                    .items_start()
                    .gap_6()
                    .child(first.flex_basis(relative(0.53)).flex_shrink_0())
                    .child(secondary.flex_1()),
            )
        } else {
            body.child(first).child(secondary)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Draft, Org, Overview, Pending, Sections};

    #[test]
    fn pending_approvals_lead_only_when_there_is_no_training_draft() {
        let mut overview = Overview {
            initial_mode: "work".into(),
            latest_draft: None,
            pending_approvals: Vec::new(),
            organization: Org {
                organization: None,
                manager: None,
            },
            failed: Sections::default(),
        };
        assert!(!overview.approvals_before_training());
        overview.pending_approvals.push(Pending {
            id: "one".into(),
            receipt: "AX-1".into(),
            title: "교육 신청".into(),
        });
        assert!(overview.approvals_before_training());
        overview.latest_draft = Some(Draft {
            id: "draft".into(),
            course: None,
            updated_at: None,
        });
        assert!(!overview.approvals_before_training());
    }
}
