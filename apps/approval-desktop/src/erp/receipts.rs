use super::*;
use crate::{native::run, ui::button};
use gpui::{IntoElement, Render};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ledger {
    rows: Vec<Receipt>,
    has_next: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    received_at: String,
    organization: String,
    number: String,
    code: String,
    name: String,
    unit: String,
    quantity: i32,
    location: String,
}

pub(super) struct Receipts {
    client: Client,
    ledger: Option<Ledger>,
    page: u32,
    busy: bool,
    error: String,
}
impl Receipts {
    pub(super) fn new(client: Client, cx: &mut Context<Self>) -> Self {
        let mut s = Self {
            client,
            ledger: None,
            page: 1,
            busy: false,
            error: String::new(),
        };
        s.load(1, cx);
        s
    }
    fn load(&mut self, page: u32, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.page = page;
        self.busy = true;
        self.ledger = None;
        self.error.clear();
        let client = self.client.clone();
        run(
            cx,
            move || client.get::<Ledger>(&format!("/api/purchase-receipts?page={page}")),
            |s, r, cx| {
                s.busy = false;
                match r {
                    Ok(l) => s.ledger = Some(l),
                    Err(e) => s.error = error_text(&e, cx),
                }
                cx.notify()
            },
        )
    }
}
impl Render for Receipts {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let mut b = stack().child(heading("입고 내역", "Goods receipts", cx));
        if !self.error.is_empty() {
            b = b.child(
                div()
                    .text_color(palette(cx).danger)
                    .child(self.error.clone()),
            )
        }
        if self.busy {
            b = b.child(caption(text(cx, "불러오는 중...", "Loading..."), cx))
        } else {
            let page = self.page;
            b = b.child(actions().child(button(
                "ledger-refresh",
                text(cx, "새로고침", "Refresh"),
                cx.listener(move |s, _, _, cx| s.load(page, cx)),
            )));
        }
        if let Some(list) = &self.ledger {
            if list.rows.is_empty() {
                b = b.child(caption(
                    text(cx, "입고 내역이 없습니다.", "No receipts recorded."),
                    cx,
                ));
            }
            for row in &list.rows {
                b = b.child(
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap_x_4()
                        .gap_y_1()
                        .min_h(crate::ui::row_height(cx))
                        .py_1()
                        .border_b_1()
                        .border_color(palette(cx).line)
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(150.))
                                .child(format!("{}   {}", row.code, row.name)),
                        )
                        .child(format!("{} {}", row.quantity, row.unit))
                        .child(caption(
                            format!(
                                "{}    /    {}    /    {}",
                                row.number, row.organization, row.location
                            ),
                            cx,
                        ))
                        .child(caption(crate::ui::date_time(cx, &row.received_at), cx)),
                );
            }
            if self.page > 1 || list.has_next {
                let page = self.page;
                b = b.child(
                    actions()
                        .when(page > 1, |d| {
                            d.child(button(
                                "ledger-prev",
                                text(cx, "이전", "Previous"),
                                cx.listener(move |s, _, _, cx| s.load(page - 1, cx)),
                            ))
                        })
                        .child(caption(
                            format!("{} {}", text(cx, "페이지", "Page"), page),
                            cx,
                        ))
                        .when(list.has_next, |d| {
                            d.child(button(
                                "ledger-next",
                                text(cx, "다음", "Next"),
                                cx.listener(move |s, _, _, cx| s.load(page + 1, cx)),
                            ))
                        }),
                );
            }
        }
        panel(b)
    }
}
