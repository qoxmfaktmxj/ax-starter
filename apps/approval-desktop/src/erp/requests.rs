use super::*;
use crate::{
    native::{go, register_draft, run, take_target},
    ui::button,
};
use gpui::{IntoElement, Render};
use gpui_component::{input::Input, select::Select};
use serde_json::json;

#[derive(Deserialize)]
struct Catalog {
    items: Vec<Item>,
    drafts: Vec<Draft>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Review {
    row_version: i32,
    review_token: String,
    lines: Vec<SourceLine>,
    steps: Vec<Step>,
}
#[derive(Deserialize)]
struct Step {
    label: String,
    name: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    id: String,
    row_version: i32,
}
struct LineForm {
    id: String,
    item: Picker,
    qty: Entity<InputState>,
}
struct Form {
    saved: Option<Draft>,
    lines: Vec<LineForm>,
    review: Option<Review>,
}
impl Form {
    fn read(&self, cx: &App, review: bool) -> Result<Vec<DraftLine>, String> {
        let mut rows = Vec::new();
        for (i, line) in self.lines.iter().enumerate() {
            let n = quantity(&line.qty.read(cx).value()).map_err(|_| {
                format!(
                    "{} {}: {}",
                    text(cx, "행", "Row"),
                    i + 1,
                    text(
                        cx,
                        "양의 정수 수량을 입력하세요.",
                        "Enter a positive whole quantity."
                    )
                )
            })?;
            rows.push(DraftLine {
                id: line.id.clone(),
                item_id: line.item.read(cx).selected_value().cloned(),
                quantity: n,
            });
        }
        validate_unique(&rows, review).map_err(|_| {
            text(
                cx,
                "중복 품목과 누락된 품목/수량을 확인하세요.",
                "Check for duplicate items and missing items or quantities.",
            )
        })?;
        Ok(rows)
    }
    fn changed(&self, cx: &App) -> bool {
        let empty = Vec::new();
        let saved = self.saved.as_ref().map(|d| &d.lines).unwrap_or(&empty);
        // 새 빈 행 자체는 사용자 입력이 아니다.
        if self.saved.is_none()
            && self.lines.iter().all(|r| {
                r.item.read(cx).selected_value().is_none() && r.qty.read(cx).value().is_empty()
            })
        {
            return false;
        }
        self.read(cx, false).as_ref() != Ok(saved)
    }
}

#[derive(Clone)]
enum Intent {
    Save { lines: Vec<DraftLine>, review: bool },
    Submit,
}
pub(super) struct Requests {
    client: Client,
    catalog: Option<Catalog>,
    form: Option<Form>,
    pending: Option<(Command, Intent)>,
    busy: bool,
    error: String,
    notice: String,
    discard: bool,
    linked: Option<String>,
}
impl Requests {
    pub(super) fn new(client: Client, _: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut this = Self {
            client,
            catalog: None,
            form: None,
            pending: None,
            busy: false,
            error: String::new(),
            notice: String::new(),
            discard: false,
            linked: None,
        };
        register_draft(cx, |this: &Self, cx| {
            let Some(form) = &this.form else {
                return String::new();
            };
            if !form.changed(cx) && this.pending.is_none() {
                return String::new();
            }
            let mut values = Vec::new();
            for row in &form.lines {
                let old = form
                    .saved
                    .as_ref()
                    .and_then(|s| s.lines.iter().find(|l| l.id == row.id));
                let id = row.item.read(cx).selected_value();
                if old.and_then(|l| l.item_id.as_ref()) != id
                    && let Some(id) = id
                {
                    if let Some(item) = this
                        .catalog
                        .as_ref()
                        .and_then(|c| c.items.iter().find(|i| &i.id == id))
                    {
                        values.push(item.name.clone())
                    }
                }
                let q = row.qty.read(cx).value();
                if !q.is_empty()
                    && old
                        .and_then(|r| r.quantity)
                        .map(|n| n.to_string())
                        .as_deref()
                        != Some(q.as_ref())
                {
                    values.push(q.to_string())
                }
            }
            if values.is_empty() {
                text(cx, "구매요청 변경", "Purchase request changes")
            } else {
                values.join("\n")
            }
        });
        this.load(cx);
        this
    }
    fn load(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.error.clear();
        let client = self.client.clone();
        run(
            cx,
            move || client.get::<Catalog>("/api/purchase-requests"),
            |this, result, cx| {
                this.busy = false;
                match result {
                    Ok(c) => this.catalog = Some(c),
                    Err(e) => {
                        this.catalog = None;
                        this.error = error_text(&e, cx);
                    }
                }
                cx.notify()
            },
        )
    }
    fn choices(&self) -> Vec<Choice> {
        self.catalog
            .iter()
            .flat_map(|c| c.items.iter())
            .map(|i| Choice {
                id: i.id.clone(),
                title: format!("{}  {} ({})", i.code, i.name, i.unit),
            })
            .collect()
    }
    fn make_line(&self, line: Option<&DraftLine>, w: &mut Window, cx: &mut App) -> LineForm {
        let mut items = self.choices();
        let value = line.and_then(|r| r.item_id.as_deref());
        if let Some(id) = value
            && !items.iter().any(|i| i.id == id)
        {
            items.push(Choice {
                id: id.into(),
                title: text(cx, "비활성 품목", "Inactive item"),
            })
        }
        LineForm {
            id: line
                .map(|l| l.id.clone())
                .unwrap_or_else(|| Uuid::new_v4().to_string()),
            item: picker(&items, value, w, cx),
            qty: input(
                &line
                    .and_then(|l| l.quantity)
                    .map(|x| x.to_string())
                    .unwrap_or_default(),
                w,
                cx,
            ),
        }
    }
    fn open(&mut self, draft: Option<Draft>, w: &mut Window, cx: &mut Context<Self>) {
        if self.busy || self.pending.is_some() {
            return;
        }
        let lines = if let Some(d) = &draft {
            d.lines
                .iter()
                .map(|l| self.make_line(Some(l), w, cx))
                .collect()
        } else {
            vec![self.make_line(None, w, cx)]
        };
        self.form = Some(Form {
            saved: draft,
            lines,
            review: None,
        });
        self.discard = false;
        self.notice.clear();
        self.error.clear();
        cx.notify();
    }
    fn add(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        if self.busy
            || self.pending.is_some()
            || self
                .form
                .as_ref()
                .is_none_or(|f| f.lines.len() >= 100 || f.review.is_some())
        {
            return;
        }
        let line = self.make_line(None, w, cx);
        self.form.as_mut().unwrap().lines.push(line);
        cx.notify()
    }
    fn back(&mut self, cx: &mut Context<Self>) {
        if self.busy || self.pending.is_some() {
            return;
        }
        if self.form.as_ref().is_some_and(|f| f.changed(cx)) {
            self.discard = true;
            cx.notify();
            return;
        }
        self.close(cx)
    }
    fn close(&mut self, cx: &mut Context<Self>) {
        self.form = None;
        self.discard = false;
        self.notice.clear();
        self.error.clear();
        self.load(cx)
    }
    fn save(&mut self, review: bool, cx: &mut Context<Self>) {
        if self.busy || self.pending.is_some() {
            return;
        }
        let Some(f) = &self.form else { return };
        let lines = match f.read(cx, review) {
            Ok(v) => v,
            Err(e) => {
                self.error = e;
                cx.notify();
                return;
            }
        };
        if let Some(d) = &f.saved
            && d.lines == lines
        {
            if review {
                self.review(d.id.clone(), d.row_version, cx)
            } else {
                self.notice = text(cx, "초안을 저장했습니다.", "Draft saved.");
                self.error.clear();
                cx.notify()
            }
            return;
        }
        let mut data = json!({"lines":lines});
        if let Some(d) = &f.saved {
            data["id"] = json!(d.id);
            data["rowVersion"] = json!(d.row_version)
        }
        self.pending = Some((
            Command::new("/api/purchase-requests".into(), data),
            Intent::Save { lines, review },
        ));
        self.send(cx)
    }
    fn review(&mut self, id: String, version: i32, cx: &mut Context<Self>) {
        let client = self.client.clone();
        self.busy = true;
        self.error.clear();
        run(
            cx,
            move || client.get::<Review>(&format!("/api/purchase-requests/{id}/review")),
            move |this, res, cx| {
                this.busy = false;
                match res {
                    Ok(r) if r.row_version == version => {
                        if let Some(f) = &mut this.form {
                            f.review = Some(r)
                        }
                    }
                    Ok(_) => {
                        this.error = text(
                            cx,
                            "초안이 변경되었습니다. 목록에서 최신 내용을 확인하세요.",
                            "The draft changed. Reopen it from the list.",
                        )
                    }
                    Err(e) => this.error = error_text(&e, cx),
                }
                cx.notify()
            },
        )
    }
    fn submit(&mut self, cx: &mut Context<Self>) {
        if self.busy || self.pending.is_some() {
            return;
        }
        let Some(f) = &self.form else { return };
        let (Some(d), Some(r)) = (&f.saved, &f.review) else {
            return;
        };
        self.pending = Some((
            Command::new(
                format!("/api/purchase-requests/{}/submit", d.id),
                json!({"rowVersion":r.row_version,"reviewToken":r.review_token}),
            ),
            Intent::Submit,
        ));
        self.send(cx)
    }
    fn send(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let Some((cmd, intent)) = self.pending.clone() else {
            return;
        };
        self.busy = true;
        self.error.clear();
        self.notice.clear();
        let client = self.client.clone();
        run(
            cx,
            move || cmd.send::<Saved>(&client),
            move |this, res, cx| {
                this.busy = false;
                match res {
                    Err(e) => {
                        if !uncertain(&e) {
                            this.pending = None;
                            if let Some(f) = &mut this.form {
                                f.review = None
                            }
                        }
                        this.error = error_text(&e, cx);
                    }
                    Ok(saved) => {
                        this.pending = None;
                        match intent {
                            Intent::Save { lines, review } => {
                                let draft = Draft {
                                    id: saved.id.clone(),
                                    row_version: saved.row_version,
                                    lines,
                                };
                                if let Some(c) = &mut this.catalog {
                                    c.drafts.retain(|d| d.id != draft.id);
                                    c.drafts.insert(0, draft.clone())
                                }
                                if let Some(f) = &mut this.form {
                                    f.saved = Some(draft)
                                }
                                this.notice = text(cx, "초안을 저장했습니다.", "Draft saved.");
                                if review {
                                    this.review(saved.id, saved.row_version, cx)
                                }
                            }
                            Intent::Submit => {
                                this.form = None;
                                this.load(cx);
                                go(Route::Submitted, Some(saved.id), cx);
                            }
                        }
                    }
                }
                cx.notify()
            },
        )
    }
}
impl Render for Requests {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if let Some(id) = take_target(Route::PurchaseRequests, cx) {
            // 상신함에서 복사한 새 초안으로 돌아올 때 이미 작성하던 내용도 보호한다.
            if !self
                .form
                .as_ref()
                .and_then(|f| f.saved.as_ref())
                .is_some_and(|d| d.id == id)
            {
                self.linked = Some(id);
                if !self.busy && self.pending.is_none() {
                    if self.form.as_ref().is_some_and(|f| f.changed(cx)) {
                        self.discard = true
                    } else {
                        self.form = None;
                        self.load(cx);
                    }
                }
            }
        }
        if !self.busy
            && self.form.is_none()
            && self.catalog.is_some()
            && let Some(id) = self.linked.take()
        {
            let draft = self
                .catalog
                .as_ref()
                .and_then(|c| c.drafts.iter().find(|d| d.id == id))
                .cloned();
            if let Some(d) = draft {
                self.open(Some(d), w, cx)
            } else {
                self.error = text(
                    cx,
                    "작성 중인 본인 초안을 찾을 수 없습니다.",
                    "Your draft could not be found.",
                )
            }
        }
        let locked = self.busy || self.pending.is_some();
        let mut body = stack();
        if !self.error.is_empty() {
            body = body.child(
                div()
                    .text_color(palette(cx).danger)
                    .child(self.error.clone()),
            )
        }
        if self.busy {
            body = body.child(caption(text(cx, "처리 중...", "Working..."), cx))
        }
        if !self.notice.is_empty() {
            body = body.child(caption(self.notice.clone(), cx))
        }
        if !self.busy && self.pending.is_some() {
            body = body.child(button(
                "req-retry",
                text(cx, "같은 요청 결과 확인", "Check previous request"),
                cx.listener(|s, _, _, cx| s.send(cx)),
            ));
        }
        if self.discard {
            body = body
                .child(caption(
                    text(
                        cx,
                        "현재 입력을 버리고 최신 초안 목록으로 돌아갈까요?",
                        "Discard these edits and reload your drafts?",
                    ),
                    cx,
                ))
                .child(
                    actions()
                        .child(button(
                            "req-stay",
                            text(cx, "계속 작성", "Keep editing"),
                            cx.listener(|s, _, _, cx| {
                                s.discard = false;
                                s.linked = None;
                                cx.notify()
                            }),
                        ))
                        .child(button(
                            "req-leave",
                            text(cx, "버리고 이동", "Discard and leave"),
                            cx.listener(|s, _, _, cx| s.close(cx)),
                        )),
                );
        } else if let Some(f) = &self.form {
            if let Some(r) = &f.review {
                body = body.child(heading("상신 전 검토", "Review before submitting", cx));
                for row in &r.lines {
                    body = body.child(block(cx).child(row.name.clone()).child(caption(
                        format!("{}    {} {}", row.code, row.quantity, row.unit),
                        cx,
                    )))
                }
                body = body.child(heading("결재선", "Approval route", cx));
                for step in &r.steps {
                    body = body.child(format!("{}    {}", step.label, step.name))
                }
                if !locked {
                    body = body.child(
                        actions()
                            .child(button(
                                "req-edit",
                                text(cx, "다시 수정", "Edit again"),
                                cx.listener(|s, _, _, cx| {
                                    if let Some(f) = &mut s.form {
                                        f.review = None
                                    }
                                    cx.notify()
                                }),
                            ))
                            .child(button(
                                "req-submit",
                                text(cx, "상신하기", "Submit request"),
                                cx.listener(|s, _, _, cx| s.submit(cx)),
                            )),
                    );
                }
            } else {
                body = body.child(heading("요청 품목", "Requested items", cx));
                for (i, row) in f.lines.iter().enumerate() {
                    let pick = Select::new(&row.item)
                        .placeholder(text(cx, "품목 선택", "Choose item"))
                        .disabled(locked);
                    let mut controls = actions()
                        .child(field(
                            format!("{} {}", text(cx, "품목", "Item"), i + 1),
                            pick,
                            cx,
                        ))
                        .child(field(
                            text(cx, "수량", "Quantity"),
                            Input::new(&row.qty).disabled(locked),
                            cx,
                        ));
                    if !locked {
                        controls = controls.child(button(
                            ("del-line", i),
                            text(cx, "행 삭제", "Remove row"),
                            cx.listener(move |s, _, _, cx| {
                                if let Some(f) = &mut s.form {
                                    if i < f.lines.len() {
                                        f.lines.remove(i);
                                    }
                                }
                                cx.notify()
                            }),
                        ));
                    }
                    body = body.child(block(cx).child(controls));
                }
                if !locked {
                    body = body.child(
                        actions()
                            .when(f.lines.len() < 100, |d| {
                                d.child(button(
                                    "req-add",
                                    text(cx, "품목 추가", "Add item"),
                                    cx.listener(|s, _, w, cx| s.add(w, cx)),
                                ))
                            })
                            .child(button(
                                "req-save",
                                text(cx, "임시저장", "Save draft"),
                                cx.listener(|s, _, _, cx| s.save(false, cx)),
                            ))
                            .child(button(
                                "req-review",
                                text(cx, "검토하기", "Review"),
                                cx.listener(|s, _, _, cx| s.save(true, cx)),
                            ))
                            .child(button(
                                "req-back",
                                text(cx, "목록으로", "Draft list"),
                                cx.listener(|s, _, _, cx| s.back(cx)),
                            )),
                    );
                }
            }
        } else {
            let mut tools = actions().child(heading("작성 중인 구매요청", "Purchase drafts", cx));
            if !locked {
                tools = tools.child(button(
                    "req-refresh",
                    text(cx, "새로고침", "Refresh"),
                    cx.listener(|s, _, _, cx| s.load(cx)),
                ));
                if self.catalog.is_some() {
                    tools = tools.child(button(
                        "req-new",
                        text(cx, "새 구매요청", "New purchase request"),
                        cx.listener(|s, _, w, cx| s.open(None, w, cx)),
                    ))
                }
            }
            body = body.child(tools);
            if let Some(data) = &self.catalog {
                if data.drafts.is_empty() {
                    body = body.child(caption(
                        text(cx, "작성 중인 구매요청이 없습니다.", "No purchase drafts."),
                        cx,
                    ))
                }
                for (i, draft) in data.drafts.iter().enumerate() {
                    let name = draft
                        .lines
                        .first()
                        .and_then(|l| {
                            data.items
                                .iter()
                                .find(|item| Some(&item.id) == l.item_id.as_ref())
                        })
                        .map(|i| i.name.clone())
                        .unwrap_or_else(|| text(cx, "품목 미선택", "No item selected"));
                    let draft = draft.clone();
                    let label = format!(
                        "{}   /   {} {}",
                        name,
                        draft.lines.len(),
                        text(cx, "행", "lines")
                    );
                    body = body.child(
                        button(
                            ("draft", i),
                            label,
                            cx.listener(move |s, _, w, cx| s.open(Some(draft.clone()), w, cx)),
                        )
                        .w_full()
                        .justify_start()
                        .min_h(crate::ui::row_height(cx))
                        .border_0()
                        .border_b_1()
                        .border_color(palette(cx).line),
                    );
                }
            }
        }
        panel(body)
    }
}
