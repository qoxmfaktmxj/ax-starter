use super::*;
use crate::{
    native::{register_draft, run},
    ui::button,
};
use gpui::{IntoElement, Render};
use gpui_component::{input::Input, select::Select};
use serde_json::json;
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Queue {
    rows: Vec<Header>,
    has_next: bool,
    suppliers: Vec<Supplier>,
}
#[derive(Deserialize)]
struct Header {
    id: String,
    title: String,
    receipt: String,
    organization: String,
}
#[derive(Deserialize)]
struct Supplier {
    id: String,
    code: String,
    name: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Line {
    #[serde(flatten)]
    base: SourceLine,
    remaining: i32,
}
#[derive(Deserialize)]
struct Source {
    id: String,
    receipt: String,
    title: String,
    organization: String,
    lines: Vec<Line>,
    orders: Vec<Order>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Order {
    id: String,
    number: String,
    supplier: String,
    confirmed_at: Option<String>,
    lines: Vec<OrderLine>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OrderLine {
    source_line_id: String,
    quantity: i32,
    received: i32,
}
#[derive(Deserialize)]
struct ResultId {
    number: Option<String>,
    #[serde(rename = "id")]
    _id: String,
}
#[derive(Clone, Hash, PartialEq, Eq)]
enum Key {
    Allocate(String),
    Fulfill(String),
}
struct Allocation {
    supplier: Picker,
    quantities: Vec<(String, Entity<InputState>)>,
    preview: Option<Value>,
}
struct ReceiptForm {
    line: Picker,
    quantity: Entity<InputState>,
    location: Entity<InputState>,
}
struct Waiting {
    cmd: Command,
    approval: String,
}
pub(super) struct Orders {
    client: Client,
    page: u32,
    queue: Option<Queue>,
    selected: Option<String>,
    source: Option<Source>,
    allocations: HashMap<String, Allocation>,
    receipts: HashMap<String, ReceiptForm>,
    pending: HashMap<Key, Waiting>,
    busy: bool,
    error: String,
    notice: String,
}
fn available_input(raw: &str, remaining: i32) -> Result<Option<i32>, ()> {
    let value = quantity(raw)?;
    if value.is_some_and(|n| n > remaining) {
        Err(())
    } else {
        Ok(value)
    }
}
impl Orders {
    pub(super) fn new(client: Client, cx: &mut Context<Self>) -> Self {
        let mut this = Self {
            client,
            page: 1,
            queue: None,
            selected: None,
            source: None,
            allocations: HashMap::new(),
            receipts: HashMap::new(),
            pending: HashMap::new(),
            busy: false,
            error: String::new(),
            notice: String::new(),
        };
        register_draft(cx, |s: &Self, cx| {
            let mut values = Vec::new();
            for form in s.allocations.values() {
                if let Some(id) = form.supplier.read(cx).selected_value()
                    && let Some(supplier) = s
                        .queue
                        .iter()
                        .flat_map(|q| &q.suppliers)
                        .find(|v| &v.id == id)
                {
                    values.push(supplier.name.clone())
                }
                for (_, field) in &form.quantities {
                    let val = field.read(cx).value();
                    if !val.is_empty() {
                        values.push(val.to_string())
                    }
                }
            }
            for form in s.receipts.values() {
                for field in [&form.quantity, &form.location] {
                    let val = field.read(cx).value();
                    if !val.is_empty() {
                        values.push(val.to_string())
                    }
                }
            }
            if !s.pending.is_empty() {
                values.push(text(cx, "처리 결과 미확인", "Submission result unknown"));
            }
            values.join("\n")
        });
        this.load_queue(1, cx);
        this
    }
    fn load_queue(&mut self, page: u32, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.selected = None;
        self.source = None;
        self.queue = None;
        self.page = page;
        self.error.clear();
        self.notice.clear();
        let client = self.client.clone();
        run(
            cx,
            move || client.get::<Queue>(&format!("/api/purchase-orders?page={page}")),
            |s, r, cx| {
                s.busy = false;
                match r {
                    Ok(q) => s.queue = Some(q),
                    Err(e) => s.error = error_text(&e, cx),
                }
                cx.notify()
            },
        );
    }
    fn load_source(&mut self, id: String, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.selected = Some(id.clone());
        self.source = None;
        self.error.clear();
        let c = self.client.clone();
        run(
            cx,
            move || c.get::<Source>(&format!("/api/purchase-requests/{id}/orders")),
            |s, r, cx| {
                s.busy = false;
                match r {
                    Ok(src) => s.source = Some(src),
                    Err(e) => s.error = error_text(&e, cx),
                }
                cx.notify()
            },
        )
    }
    fn make_allocation(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let (Some(src), Some(q)) = (&self.source, &self.queue) else {
            return;
        };
        if self.allocations.contains_key(&src.id) {
            return;
        }
        let choices = q
            .suppliers
            .iter()
            .map(|s| Choice {
                id: s.id.clone(),
                title: format!("{} / {}", s.code, s.name),
            })
            .collect::<Vec<_>>();
        let quantities = src
            .lines
            .iter()
            .filter(|l| l.remaining > 0)
            .map(|l| (l.base.source_line_id.clone(), input("", w, cx)))
            .collect();
        self.allocations.insert(
            src.id.clone(),
            Allocation {
                supplier: picker(&choices, None, w, cx),
                quantities,
                preview: None,
            },
        );
        self.error.clear();
        cx.notify()
    }
    fn verify(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let Some(src) = &self.source else { return };
        let Some(form) = self.allocations.get_mut(&src.id) else {
            return;
        };
        let Some(supplier) = form.supplier.read(cx).selected_value().cloned() else {
            self.fail(text(cx, "공급사를 선택하세요.", "Choose a supplier."), cx);
            return;
        };
        let mut lines = Vec::new();
        for (id, field) in &form.quantities {
            let remaining = src
                .lines
                .iter()
                .find(|x| &x.base.source_line_id == id)
                .map_or(0, |l| l.remaining);
            match available_input(&field.read(cx).value(), remaining) {
                Ok(Some(n)) => lines.push(json!({"sourceLineId":id,"quantity":n})),
                Ok(None) => {}
                Err(()) => {
                    self.fail(
                        text(
                            cx,
                            "품목별 배정 수량은 잔량 이내의 양의 정수여야 합니다.",
                            "Enter whole allocation quantities within the remaining balances.",
                        ),
                        cx,
                    );
                    return;
                }
            }
        }
        if lines.is_empty() {
            self.fail(
                text(
                    cx,
                    "배정할 수량을 입력하세요.",
                    "Enter a quantity to allocate.",
                ),
                cx,
            );
            return;
        }
        form.preview = Some(json!({"supplierId":supplier,"lines":lines}));
        self.error.clear();
        cx.notify()
    }
    fn create_order(&mut self, cx: &mut Context<Self>) {
        let Some(src) = &self.source else { return };
        let Some(body) = self
            .allocations
            .get(&src.id)
            .and_then(|a| a.preview.clone())
        else {
            return;
        };
        let id = src.id.clone();
        self.start(Key::Allocate(id.clone()), id, "orders", body, cx)
    }
    fn make_receipt(&mut self, order_id: &str, w: &mut Window, cx: &mut Context<Self>) {
        if self.busy || self.receipts.contains_key(order_id) {
            return;
        }
        let Some(src) = &self.source else { return };
        let Some(order) = src.orders.iter().find(|o| o.id == order_id) else {
            return;
        };
        let choices = order
            .lines
            .iter()
            .filter(|l| l.quantity > l.received)
            .filter_map(|l| {
                let item = src
                    .lines
                    .iter()
                    .find(|x| x.base.source_line_id == l.source_line_id)?;
                Some(Choice {
                    id: l.source_line_id.clone(),
                    title: format!(
                        "{}  {} ({})",
                        item.base.code, item.base.name, item.base.unit
                    ),
                })
            })
            .collect::<Vec<_>>();
        if choices.is_empty() {
            return;
        }
        self.receipts.insert(
            order_id.into(),
            ReceiptForm {
                line: picker(&choices, Some(&choices[0].id), w, cx),
                quantity: input("", w, cx),
                location: input("", w, cx),
            },
        );
        self.error.clear();
        cx.notify()
    }
    fn fulfill(&mut self, order_id: &str, receive: bool, cx: &mut Context<Self>) {
        let Some(src) = &self.source else { return };
        let Some(order) = src.orders.iter().find(|o| o.id == order_id) else {
            return;
        };
        let body = if receive {
            let Some(f) = self.receipts.get(order_id) else {
                return;
            };
            let line_id = f.line.read(cx).selected_value();
            let remaining = order
                .lines
                .iter()
                .find(|l| Some(&l.source_line_id) == line_id)
                .map_or(0, |l| l.quantity - l.received);
            let Ok(Some(n)) = available_input(&f.quantity.read(cx).value(), remaining) else {
                self.fail(
                    text(
                        cx,
                        "미입고 잔량 이내의 양의 정수 수량을 입력하세요.",
                        "Enter a positive whole quantity within the outstanding balance.",
                    ),
                    cx,
                );
                return;
            };
            let raw = f.location.read(cx).value();
            let loc = raw.trim();
            if loc.is_empty() || loc.encode_utf16().count() > 80 {
                self.fail(
                    text(
                        cx,
                        "입고 위치를 1~80자로 입력하세요.",
                        "Enter a receiving location (1 to 80 characters).",
                    ),
                    cx,
                );
                return;
            }
            json!({"action":"receive","orderId":order_id,"sourceLineId":line_id,"location":loc,"quantity":n})
        } else {
            json!({"action":"confirm","orderId":order_id})
        };
        let id = src.id.clone();
        self.start(Key::Fulfill(order_id.into()), id, "fulfillment", body, cx)
    }
    fn fail(&mut self, message: String, cx: &mut Context<Self>) {
        self.error = message;
        cx.notify()
    }
    fn start(
        &mut self,
        key: Key,
        approval: String,
        suffix: &str,
        body: Value,
        cx: &mut Context<Self>,
    ) {
        if self.busy || self.pending.contains_key(&key) {
            return;
        }
        let cmd = Command::new(format!("/api/purchase-requests/{approval}/{suffix}"), body);
        self.pending.insert(key.clone(), Waiting { approval, cmd });
        self.send(key, cx)
    }
    fn send(&mut self, key: Key, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let Some(wait) = self.pending.get(&key) else {
            return;
        };
        self.busy = true;
        self.error.clear();
        self.notice.clear();
        let cmd = wait.cmd.clone();
        let cmd_action_is_receipt = cmd.body["action"] == "receive";
        let src = wait.approval.clone();
        let c = self.client.clone();
        run(
            cx,
            move || cmd.send::<ResultId>(&c),
            move |s, r, cx| {
                s.busy = false;
                match r {
                    Ok(done) => {
                        s.pending.remove(&key);
                        match key {
                            Key::Allocate(ref id) => {
                                s.allocations.remove(id);
                            }
                            Key::Fulfill(ref id) => {
                                s.receipts.remove(id);
                            }
                        }
                        s.notice = if let Some(number) = done.number {
                            format!(
                                "{}    {}",
                                text(cx, "발주 초안을 생성했습니다.", "Order draft created."),
                                number
                            )
                        } else if cmd_action_is_receipt {
                            text(cx, "입고를 등록했습니다.", "Receipt recorded.")
                        } else {
                            text(cx, "발주를 확정했습니다.", "Order confirmed.")
                        };
                        s.load_source(src, cx);
                    }
                    Err(e) => {
                        if !uncertain(&e) {
                            s.pending.remove(&key);
                            if let Key::Allocate(ref id) = key
                                && let Some(f) = s.allocations.get_mut(id)
                            {
                                f.preview = None
                            }
                            if e.status() == Some(403) || e.status() == Some(404) {
                                s.source = None;
                                s.queue = None;
                                s.selected = None;
                            }
                        }
                        s.error = error_text(&e, cx);
                    }
                }
                cx.notify()
            },
        );
    }
    fn render_allocation(&self, src: &Source, cx: &mut Context<Self>) -> Div {
        let key = Key::Allocate(src.id.clone());
        let waiting = self.pending.contains_key(&key);
        let locked = self.busy || waiting;
        let mut b = block(cx).child(heading("공급사별 발주 배정", "Allocate to a supplier", cx));
        if let Some(f) = self.allocations.get(&src.id) {
            if let Some(body) = &f.preview {
                let supplier = body["supplierId"]
                    .as_str()
                    .and_then(|id| self.queue.as_ref()?.suppliers.iter().find(|s| s.id == id));
                if let Some(supplier) = supplier {
                    b = b.child(supplier.name.clone())
                }
                for l in body["lines"].as_array().into_iter().flatten() {
                    if let Some(item) = src.lines.iter().find(|i| {
                        Some(i.base.source_line_id.as_str()) == l["sourceLineId"].as_str()
                    }) {
                        b = b.child(format!(
                            "{}    {} {}",
                            item.base.name, l["quantity"], item.base.unit
                        ));
                    }
                }
                if !locked {
                    b = b.child(
                        actions()
                            .child(button(
                                "alloc-edit",
                                text(cx, "다시 수정", "Edit again"),
                                cx.listener(|s, _, _, cx| {
                                    if let Some(f) =
                                        s.selected.as_ref().and_then(|id| s.allocations.get_mut(id))
                                    {
                                        f.preview = None
                                    }
                                    cx.notify()
                                }),
                            ))
                            .child(button(
                                "alloc-create",
                                text(cx, "발주 초안 생성", "Create order draft"),
                                cx.listener(|s, _, _, cx| s.create_order(cx)),
                            )),
                    );
                }
            } else {
                b = b.child(field(
                    text(cx, "발주 공급사", "Supplier"),
                    Select::new(&f.supplier)
                        .placeholder(text(cx, "공급사 선택", "Choose supplier"))
                        .disabled(locked),
                    cx,
                ));
                for (id, qty) in &f.quantities {
                    if let Some(item) = src.lines.iter().find(|l| l.base.source_line_id == *id) {
                        b = b.child(field(
                            format!(
                                "{}    {} {} {}",
                                item.base.name,
                                text(cx, "잔량", "Remaining"),
                                item.remaining,
                                item.base.unit
                            ),
                            Input::new(qty).disabled(locked),
                            cx,
                        ));
                    }
                }
                if !locked {
                    b = b.child(
                        actions()
                            .child(button(
                                "alloc-verify",
                                text(cx, "배정 검토", "Review allocation"),
                                cx.listener(|s, _, _, cx| s.verify(cx)),
                            ))
                            .child(button(
                                "alloc-reset",
                                text(cx, "배정 입력 초기화", "Clear allocation"),
                                cx.listener(|s, _, _, cx| {
                                    if let Some(id) = s.selected.as_ref() {
                                        s.allocations.remove(id);
                                    }
                                    cx.notify()
                                }),
                            )),
                    );
                }
            }
        } else if !locked && src.lines.iter().any(|l| l.remaining > 0) {
            b = b.child(actions().child(button(
                "allocate",
                text(cx, "배정 작성", "Allocate items"),
                cx.listener(|s, _, w, cx| s.make_allocation(w, cx)),
            )));
        } else if !src.lines.iter().any(|l| l.remaining > 0) {
            b = b.child(caption(text(cx, "전환 완료", "Fully allocated"), cx))
        }
        if waiting && !self.busy {
            b = b.child(actions().child(button(
                "alloc-retry",
                text(cx, "이전 요청 결과 확인", "Check previous request"),
                cx.listener(move |s, _, _, cx| s.send(key.clone(), cx)),
            )));
        }
        b
    }

    fn render_order(
        &self,
        src: &Source,
        order: &Order,
        index: usize,
        cx: &mut Context<Self>,
    ) -> Div {
        let key = Key::Fulfill(order.id.clone());
        let waiting = self.pending.contains_key(&key);
        let locked = self.busy || waiting;
        let mut b = block(cx)
            .child(heading(&order.number, &order.number, cx))
            .child(caption(order.supplier.clone(), cx));
        let outstanding = order.lines.iter().any(|l| l.quantity > l.received);
        for line in &order.lines {
            if let Some(item) = src
                .lines
                .iter()
                .find(|i| i.base.source_line_id == line.source_line_id)
            {
                b = b.child(format!(
                    "{}     {} {} / {} {} / {} {} {}",
                    item.base.name,
                    text(cx, "발주", "Ordered"),
                    line.quantity,
                    text(cx, "입고", "Received"),
                    line.received,
                    text(cx, "잔량", "Remaining"),
                    line.quantity - line.received,
                    item.base.unit
                ))
            }
        }
        let oid = order.id.clone();
        if waiting {
            if let Some(record) = self.pending.get(&key)
                && record.cmd.body["action"] == "receive"
            {
                let data = &record.cmd.body;
                let label = src
                    .lines
                    .iter()
                    .find(|l| Some(l.base.source_line_id.as_str()) == data["sourceLineId"].as_str())
                    .map(|i| i.base.name.as_str())
                    .unwrap_or("");
                b = b.child(format!(
                    "{}    /    {}    /    {}",
                    label,
                    data["location"].as_str().unwrap_or(""),
                    data["quantity"]
                ));
            }

            b = b.child(caption(
                text(cx, "처리 결과 미확인", "Submission result unknown"),
                cx,
            ));
            if !self.busy {
                b = b.child(actions().child(button(
                    ("fulfill-retry", index),
                    text(cx, "같은 요청 결과 확인", "Check previous request"),
                    cx.listener(move |s, _, _, cx| s.send(key.clone(), cx)),
                )))
            }
        } else if order.confirmed_at.is_none() && !self.busy {
            b = b.child(actions().child(button(
                ("confirm", index),
                text(cx, "발주 확정", "Confirm order"),
                cx.listener(move |s, _, _, cx| s.fulfill(&oid, false, cx)),
            )));
        } else if let Some(f) = self.receipts.get(&order.id) {
            b = b
                .child(field(
                    text(cx, "입고 품목", "Item to receive"),
                    Select::new(&f.line).disabled(locked),
                    cx,
                ))
                .child(
                    actions()
                        .child(field(
                            text(cx, "입고 위치", "Receiving location"),
                            Input::new(&f.location).disabled(locked),
                            cx,
                        ))
                        .child(field(
                            text(cx, "입고 수량", "Quantity received"),
                            Input::new(&f.quantity).disabled(locked),
                            cx,
                        )),
                );
            if !locked {
                let reset = order.id.clone();
                b = b.child(
                    actions()
                        .child(button(
                            ("receive", index),
                            text(cx, "입고 등록", "Record receipt"),
                            cx.listener(move |s, _, _, cx| s.fulfill(&oid, true, cx)),
                        ))
                        .child(button(
                            ("receipt-reset", index),
                            text(cx, "입고 입력 초기화", "Clear receipt"),
                            cx.listener(move |s, _, _, cx| {
                                s.receipts.remove(&reset);
                                cx.notify()
                            }),
                        )),
                );
            }
        } else if outstanding && !self.busy {
            b = b.child(actions().child(button(
                ("receipt-edit", index),
                text(cx, "입고 작성", "Enter receipt"),
                cx.listener(move |s, _, w, cx| s.make_receipt(&oid, w, cx)),
            )));
        } else if !outstanding {
            b = b.child(caption(text(cx, "입고 완료", "Fully received"), cx))
        }
        b
    }
}
impl Render for Orders {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let mut b = stack();
        if !self.notice.is_empty() {
            b = b.child(caption(self.notice.clone(), cx))
        }
        if !self.error.is_empty() {
            b = b.child(
                div()
                    .text_color(palette(cx).danger)
                    .child(self.error.clone()),
            )
        }
        if self.busy {
            b = b.child(caption(text(cx, "불러오는 중...", "Loading..."), cx))
        }
        if let Some(id) = self.selected.clone() {
            if !self.busy {
                let refresh = id.clone();
                let page = self.page;
                b = b.child(
                    actions()
                        .child(button(
                            "orders-back",
                            text(cx, "승인된 요청 목록", "Approved requests"),
                            cx.listener(move |s, _, _, cx| s.load_queue(page, cx)),
                        ))
                        .child(button(
                            "orders-detail-reload",
                            text(cx, "잔량 다시 조회", "Refresh balances"),
                            cx.listener(move |s, _, _, cx| s.load_source(refresh.clone(), cx)),
                        )),
                );
            }
            if let Some(src) = &self.source {
                b = b.child(heading(&src.title, &src.title, cx)).child(caption(
                    format!("{}    {}", src.receipt, src.organization),
                    cx,
                ));
                for l in &src.lines {
                    b = b.child(format!(
                        "{}   {}    {} {}    /    {} {} {}",
                        l.base.code,
                        l.base.name,
                        text(cx, "승인", "Approved"),
                        l.base.quantity,
                        text(cx, "잔량", "Remaining"),
                        l.remaining,
                        l.base.unit
                    ))
                }
                b = b.child(self.render_allocation(src, cx));
                for (i, order) in src.orders.iter().enumerate() {
                    b = b.child(self.render_order(src, order, i, cx))
                }
            }
        } else {
            b = b.child(heading("승인된 구매요청", "Approved purchase requests", cx));
            if !self.busy {
                let page = self.page;
                b = b.child(actions().child(button(
                    "queue-refresh",
                    text(cx, "새로고침", "Refresh"),
                    cx.listener(move |s, _, _, cx| s.load_queue(page, cx)),
                )))
            }
            if let Some(q) = &self.queue {
                if q.rows.is_empty() {
                    b = b.child(caption(
                        text(
                            cx,
                            "담당 범위의 승인된 요청이 없습니다.",
                            "No approved requests in your scope.",
                        ),
                        cx,
                    ))
                }
                for (i, h) in q.rows.iter().enumerate() {
                    let id = h.id.clone();
                    b = b.child(
                        button(
                            ("approved", i),
                            h.title.clone(),
                            cx.listener(move |s, _, _, cx| {
                                s.notice.clear();
                                s.load_source(id.clone(), cx)
                            }),
                        )
                        .w_full()
                        .min_h(crate::ui::row_height(cx))
                        .justify_between()
                        .border_0()
                        .border_b_1()
                        .border_color(palette(cx).line)
                        .child(caption(format!("{}    {}", h.receipt, h.organization), cx)),
                    );
                }
                if !self.busy {
                    let page = self.page;
                    b = b.child(
                        actions()
                            .when(page > 1, |d| {
                                d.child(button(
                                    "queue-prev",
                                    text(cx, "이전", "Previous"),
                                    cx.listener(move |s, _, _, cx| s.load_queue(page - 1, cx)),
                                ))
                            })
                            .child(caption(
                                format!("{} {}", text(cx, "페이지", "Page"), page),
                                cx,
                            ))
                            .when(q.has_next, |d| {
                                d.child(button(
                                    "queue-next",
                                    text(cx, "다음", "Next"),
                                    cx.listener(move |s, _, _, cx| s.load_queue(page + 1, cx)),
                                ))
                            }),
                    );
                }
            }
        }
        panel(b)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn partial_allocations_support_blank_lines_and_bound_each_line() {
        assert_eq!(available_input("", 0), Ok(None));
        assert_eq!(available_input("3", 3), Ok(Some(3)));
        assert!(available_input("4", 3).is_err());
        assert!(available_input("1", 0).is_err());
    }
}
