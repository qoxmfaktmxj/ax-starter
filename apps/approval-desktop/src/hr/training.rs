use super::*;
use crate::native::{go, register_draft, run, take_target};

struct Editor {
    id: Option<String>,
    version: Option<i64>,
    course: Option<String>,
    reason: Entity<InputState>,
    original_course: Option<String>,
    original_reason: String,
}
impl Editor {
    fn open(doc: &Value, w: &mut Window, cx: &mut App) -> Self {
        let course = doc["course"]["id"].as_str().map(ToOwned::to_owned);
        let reason = strv(doc, "reason").to_owned();
        Self {
            id: doc["id"].as_str().map(ToOwned::to_owned),
            version: doc["rowVersion"].as_i64(),
            course: course.clone(),
            reason: input(&reason, true, w, cx),
            original_course: course,
            original_reason: reason,
        }
    }
    fn dirty(&self, cx: &App) -> bool {
        self.course != self.original_course
            || self.reason.read(cx).value().as_str() != self.original_reason
    }
    fn data(&self, cx: &App) -> Value {
        let mut v = json!({"courseId":self.course,"reason":self.reason.read(cx).value().as_str()});
        if let Some(id) = &self.id {
            v["id"] = json!(id);
            v["rowVersion"] = json!(self.version)
        }
        v
    }
}
pub(super) struct Training {
    client: Client,
    inbox: Option<Value>,
    edit: Option<Editor>,
    pending_open: Option<Value>,
    requested: Option<String>,
    review: Option<Value>,
    choosing: bool,
    busy: bool,
    discard: bool,
    notice: String,
    filter: Entity<InputState>,
    term: String,
    cmd: Command,
    submit_cmd: Command,
    unknown: bool,
}
impl Training {
    pub fn new(client: Client, w: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut this = Self {
            client,
            inbox: None,
            edit: None,
            pending_open: None,
            requested: None,
            review: None,
            choosing: false,
            busy: false,
            discard: false,
            notice: String::new(),
            filter: input("", false, w, cx),
            term: String::new(),
            cmd: Command::default(),
            submit_cmd: Command::default(),
            unknown: false,
        };
        register_draft(cx, |this: &Self, cx| {
            this.edit
                .as_ref()
                .filter(|e| e.dirty(cx))
                .map(|e| {
                    let mut values = Vec::new();
                    if e.course != e.original_course {
                        if let Some(id) = &e.course {
                            values.push(
                                this.inbox
                                    .as_ref()
                                    .and_then(|d| {
                                        list(d, "courses").iter().find(|c| strv(c, "id") == id)
                                    })
                                    .map(|c| strv(c, "name").to_owned())
                                    .unwrap_or_else(|| id.clone()),
                            );
                        }
                    }
                    if e.reason.read(cx).value().as_str() != e.original_reason {
                        values.push(e.reason.read(cx).value().to_string());
                    }
                    if values.iter().all(|v| v.is_empty()) {
                        text(cx, "교육 신청 변경", "Training request changes")
                    } else {
                        values.join("\n")
                    }
                })
                .unwrap_or_default()
        });
        this.load(cx);
        this
    }
    fn load(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        let api = self.client.clone();
        run(
            cx,
            move || api.get::<Value>("/api/requests"),
            |this, res, cx| {
                this.busy = false;
                match res {
                    Ok(v) => this.inbox = Some(v),
                    Err(e) => {
                        this.inbox = None;
                        this.notice = e.to_string()
                    }
                }
                cx.notify()
            },
        );
    }
    fn open(&mut self, id: String, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        let api = self.client.clone();
        self.notice.clear();
        run(
            cx,
            move || api.get::<Value>(&format!("/api/requests/{id}")),
            |this, res, cx| {
                this.busy = false;
                match res {
                    Ok(v) => this.pending_open = Some(v),
                    Err(e) => this.notice = e.to_string(),
                }
                cx.notify()
            },
        );
    }
    fn save(&mut self, review: bool, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let Some(e) = self.edit.as_ref() else { return };
        let snapshot = e.data(cx);
        if review && (e.course.is_none() || e.reason.read(cx).value().trim().is_empty()) {
            self.notice = text(
                cx,
                "과정과 신청 사유를 입력하세요.",
                "Select a course and enter a reason.",
            );
            cx.notify();
            return;
        }
        let needs_save = e.id.is_none() || e.dirty(cx);
        let existing = json!({"id":e.id,"rowVersion":e.version});
        let body = self.cmd.body(snapshot.clone());
        let api = self.client.clone();
        self.busy = true;
        self.notice.clear();
        run(
            cx,
            move || {
                let saved = if needs_save {
                    api.post::<Value>("/api/requests", &body)?
                } else {
                    existing
                };
                let prepared = if review {
                    Some(api.get::<Value>(&format!("/api/requests/{}/review", strv(&saved, "id"))))
                } else {
                    None
                };
                Ok((saved, prepared))
            },
            move |this, result, cx| {
                this.busy = false;
                match result {
                    Ok((saved, prepared)) => {
                        this.unknown = false;
                        this.cmd.clear();
                        if let Some(e) = this.edit.as_mut() {
                            e.id = saved["id"].as_str().map(ToOwned::to_owned);
                            e.version = saved["rowVersion"].as_i64();
                            e.original_course =
                                snapshot["courseId"].as_str().map(ToOwned::to_owned);
                            e.original_reason = strv(&snapshot, "reason").to_owned();
                        }
                        match prepared {
                            Some(Ok(r))
                                if r["rowVersion"] != saved["rowVersion"]
                                    || r["courseId"] != snapshot["courseId"]
                                    || r["reason"] != snapshot["reason"] =>
                            {
                                this.review = None;
                                this.notice = text(
                                    cx,
                                    "다른 화면에서 초안을 수정했습니다. 목록에서 최신 초안을 다시 여세요.",
                                    "The draft changed elsewhere. Reopen the latest version.",
                                );
                            }
                            Some(Ok(r)) => {
                                this.review = Some(r);
                                this.choosing = false
                            }
                            Some(Err(err)) => this.notice = err.to_string(),
                            None => this.notice = text(cx, "초안을 저장했습니다.", "Draft saved."),
                        }
                    }
                    Err(err) => {
                        this.unknown =
                            err.status().is_none() || err.status().is_some_and(|s| s >= 500);
                        this.notice = err.to_string()
                    }
                }
                cx.notify()
            },
        )
    }
    fn submit(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let Some((id, review)) = self
            .edit
            .as_ref()
            .and_then(|e| e.id.clone())
            .zip(self.review.as_ref())
        else {
            return;
        };
        let data = self
            .submit_cmd
            .body(json!({"rowVersion":review["rowVersion"],"reviewToken":review["reviewToken"]}));
        let api = self.client.clone();
        self.busy = true;
        run(
            cx,
            move || api.post::<Value>(&format!("/api/requests/{id}/submit"), &data),
            |this, res, cx| {
                this.busy = false;
                match res {
                    Ok(doc) => {
                        this.clear();
                        this.load(cx);
                        go(Route::Submitted, Some(strv(&doc, "id").to_owned()), cx);
                    }
                    Err(e) => {
                        this.unknown = e.status().is_none() || e.status().is_some_and(|s| s >= 500);
                        this.notice = e.to_string();
                        if !this.unknown {
                            this.review = None;
                            this.submit_cmd.clear()
                        }
                    }
                }
                cx.notify()
            },
        )
    }
    fn clear(&mut self) {
        self.edit = None;
        self.review = None;
        self.choosing = false;
        self.discard = false;
        self.unknown = false;
        self.notice.clear();
        self.cmd.clear();
        self.submit_cmd.clear()
    }
    fn back(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        if self.unknown || self.edit.as_ref().is_some_and(|e| e.dirty(cx)) {
            self.discard = true;
        } else {
            self.clear();
            self.load(cx);
        }
        cx.notify()
    }
}
impl Render for Training {
    fn render(&mut self, w: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if let Some(target) = take_target(Route::Training, cx) {
            self.requested = Some(target);
        }
        if !self.busy && self.inbox.is_some() {
            if let Some(target) = self.requested.take() {
                if self.edit.as_ref().and_then(|e| e.id.as_ref()) == Some(&target) {
                } else if self.edit.as_ref().is_some_and(|e| e.dirty(cx)) || self.unknown {
                    self.requested = Some(target);
                    self.discard = true;
                } else {
                    self.clear();
                    if target == "new" {
                        self.pending_open = Some(Value::Null)
                    } else {
                        self.open(target, cx)
                    }
                }
            }
        }
        if let Some(v) = self.pending_open.take() {
            self.clear();
            self.edit = Some(Editor::open(&v, w, cx));
        }
        let mut body = div()
            .id("training-body")
            .size_full()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_3();
        if let Some(e) = &self.edit {
            let disabled = self.busy || self.unknown || self.discard;
            let course = self
                .inbox
                .as_ref()
                .and_then(|r| {
                    list(r, "courses")
                        .iter()
                        .find(|c| Some(strv(c, "id")) == e.course.as_deref())
                })
                .map(|c| format!("{}  {}", strv(c, "code"), strv(c, "name")))
                .unwrap_or_else(|| text(cx, "과정 미선택", "No course selected"));
            body = body.child(line(text(cx, "교육 과정", "Training course"), course, cx));
            if let Some(r) = &self.review {
                body = body.child(line(
                    text(cx, "신청 사유", "Reason"),
                    e.reason.read(cx).value(),
                    cx,
                ));
                let mut stages = panel(text(cx, "상신 결재선", "Approval route"), cx);
                for step in list(r, "steps") {
                    stages = stages.child(line(
                        strv(step, "label").to_owned(),
                        strv(step, "name").to_owned(),
                        cx,
                    ));
                }
                body = body.child(stages);
                if !self.busy {
                    let mut controls = tools().child(btn(
                        "submit-training",
                        text(
                            cx,
                            if self.unknown {
                                "상신 결과 확인"
                            } else {
                                "상신하기"
                            },
                            if self.unknown {
                                "Check submission"
                            } else {
                                "Submit"
                            },
                        ),
                        cx,
                        |x: &mut Self, _, cx| x.submit(cx),
                    ));
                    if !disabled {
                        controls = controls.child(btn(
                            "edit-training",
                            text(cx, "다시 수정", "Edit again"),
                            cx,
                            |x: &mut Self, _, cx| {
                                x.review = None;
                                x.notice.clear();
                                x.submit_cmd.clear();
                                cx.notify()
                            },
                        ));
                    }
                    body = body.child(controls)
                }
            } else {
                if !disabled {
                    body = body.child(tools().child(btn(
                        "training-course",
                        text(cx, "과정 찾기", "Find course"),
                        cx,
                        |x: &mut Self, _, cx| {
                            x.choosing = !x.choosing;
                            cx.notify()
                        },
                    )));
                }
                if self.choosing && !disabled {
                    let mut options = div()
                        .id("training-courses")
                        .max_h(px(220.))
                        .overflow_y_scroll()
                        .flex()
                        .flex_col()
                        .gap_1();
                    if let Some(data) = &self.inbox {
                        for c in list(data, "courses") {
                            let id = strv(c, "id").to_owned();
                            options = options.child(btn(
                                key(&format!("course-{id}")),
                                format!("{}  {}", strv(c, "code"), strv(c, "name")),
                                cx,
                                move |x: &mut Self, _, cx| {
                                    x.edit.as_mut().unwrap().course = Some(id.clone());
                                    x.choosing = false;
                                    cx.notify()
                                },
                            ));
                        }
                    }
                    body = body.child(options)
                }
                body = body.child(
                    div()
                        .flex()
                        .flex_col()
                        .flex_none()
                        .gap_1()
                        .child(
                            div()
                                .text_sm()
                                .child(text(cx, "신청 사유", "Reason for request")),
                        )
                        .child(Input::new(&e.reason).h(px(96.)).disabled(disabled)),
                );
                if !self.busy && !self.discard {
                    let mut controls = tools().child(btn(
                        "save-training",
                        text(
                            cx,
                            if self.unknown {
                                "저장 결과 확인"
                            } else {
                                "임시저장"
                            },
                            if self.unknown {
                                "Check save"
                            } else {
                                "Save draft"
                            },
                        ),
                        cx,
                        |x: &mut Self, _, cx| x.save(false, cx),
                    ));
                    if self.client.can("education.submit") && !self.unknown {
                        controls = controls.child(btn(
                            "review-training",
                            text(cx, "검토하기", "Review request"),
                            cx,
                            |x: &mut Self, _, cx| x.save(true, cx),
                        ));
                    }
                    body = body.child(controls)
                }
            }
            if self.discard {
                body = body
                    .child(note(
                        &text(
                            cx,
                            "이 화면의 변경을 버릴까요?",
                            "Discard changes to this form?",
                        ),
                        cx,
                    ))
                    .child(
                        tools()
                            .child(btn(
                                "keep-training",
                                text(cx, "계속 편집", "Keep editing"),
                                cx,
                                |x: &mut Self, _, cx| {
                                    x.requested = None;
                                    x.discard = false;
                                    cx.notify()
                                },
                            ))
                            .child(btn(
                                "discard-training",
                                text(cx, "버리고 목록으로", "Discard and return"),
                                cx,
                                |x: &mut Self, _, cx| {
                                    x.clear();
                                    x.load(cx)
                                },
                            )),
                    );
            } else if !self.busy {
                body = body.child(tools().child(btn(
                    "back-training",
                    text(cx, "목록으로", "Back to list"),
                    cx,
                    |x: &mut Self, _, cx| x.back(cx),
                )));
            }
        } else {
            body = body.child(
                tools()
                    .child(field(
                        text(cx, "과정명 또는 초안 ID", "Course or draft ID"),
                        &self.filter,
                        false,
                        cx,
                    ))
                    .child(btn(
                        "filter-training",
                        text(cx, "검색", "Search"),
                        cx,
                        |x: &mut Self, _, cx| {
                            x.term = x.filter.read(cx).value().trim().to_lowercase();
                            cx.notify()
                        },
                    )),
            );
            if !self.busy {
                let mut actions = tools().child(btn(
                    "refresh-training",
                    text(cx, "새로고침", "Refresh"),
                    cx,
                    |x: &mut Self, _, cx| x.load(cx),
                ));
                if self.inbox.is_some() {
                    actions = actions.child(btn(
                        "new-training",
                        text(cx, "새 교육 신청", "New training request"),
                        cx,
                        |x: &mut Self, w, cx| {
                            x.edit = Some(Editor::open(&Value::Null, w, cx));
                            x.notice.clear();
                            cx.notify()
                        },
                    ))
                }
                body = body.child(actions)
            }
            if let Some(inbox) = &self.inbox {
                let mut drafts = panel(text(cx, "작성 중인 신청", "Training drafts"), cx);
                let mut count = 0;
                for d in list(inbox, "drafts") {
                    let id = strv(d, "id").to_owned();
                    let c = &d["course"];
                    let label = if c.is_object() {
                        format!("{}  {}", strv(c, "code"), strv(c, "name"))
                    } else {
                        text(cx, "과정 미선택", "No course selected")
                    };
                    if !format!("{label} {id}").to_lowercase().contains(&self.term) {
                        continue;
                    }
                    count += 1;
                    drafts = drafts.child(btn(
                        key(&format!("draft-{id}")),
                        format!(
                            "{label}   /   {}",
                            crate::ui::date_time(cx, strv(d, "updatedAt"))
                        ),
                        cx,
                        move |x: &mut Self, _, cx| x.open(id.clone(), cx),
                    ));
                }
                if count == 0 {
                    drafts = drafts.child(note(
                        &text(cx, "표시할 교육 신청이 없습니다.", "No matching drafts."),
                        cx,
                    ))
                }
                body = body.child(drafts)
            }
        }
        if self.busy {
            body = body.child(note(&text(cx, "처리 중...", "Working..."), cx))
        }
        if !self.notice.is_empty() {
            body = body.child(note(&self.notice, cx))
        }
        body
    }
}
