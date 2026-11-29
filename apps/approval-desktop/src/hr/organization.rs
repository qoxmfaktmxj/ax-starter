use super::*;
use crate::native::{register_draft, run};

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Account,
    Manager,
}
impl Kind {
    fn bucket(self) -> &'static str {
        match self {
            Self::Account => "accounts",
            Self::Manager => "organizations",
        }
    }
    fn field(self) -> &'static str {
        match self {
            Self::Account => "employeeId",
            Self::Manager => "managerEmployeeId",
        }
    }
}

pub(super) struct Directory {
    client: Client,
    profile: bool,
    data: Option<Value>,
    kind: Kind,
    target: String,
    choice: Option<String>,
    picking: bool,
    targets_open: bool,
    busy: bool,
    notice: String,
    cmd: Command,
}
impl Directory {
    pub fn new(route: Route, client: Client, cx: &mut Context<Self>) -> Self {
        let mut this = Self {
            client,
            profile: matches!(route, Route::Profile),
            data: None,
            kind: Kind::Account,
            target: String::new(),
            choice: None,
            picking: false,
            targets_open: true,
            busy: false,
            notice: String::new(),
            cmd: Command::default(),
        };
        register_draft(cx, |this: &Self, _| {
            if this.changed() {
                this.choice.clone().unwrap_or_else(|| "연결 해제".into())
            } else {
                String::new()
            }
        });
        this.load(cx);
        this
    }
    fn mgmt(&self) -> &Value {
        self.data
            .as_ref()
            .map(|d| &d["management"])
            .unwrap_or(&Value::Null)
    }
    fn targets(&self) -> &[Value] {
        list(self.mgmt(), self.kind.bucket())
    }
    fn target_row(&self) -> Option<&Value> {
        self.targets().iter().find(|r| strv(r, "id") == self.target)
    }
    fn initial(&self) -> Option<String> {
        self.target_row()
            .and_then(|r| r[self.kind.field()].as_str())
            .map(ToOwned::to_owned)
    }
    fn changed(&self) -> bool {
        self.target_row().is_some() && self.choice != self.initial()
    }
    fn load(&mut self, cx: &mut Context<Self>) {
        if self.busy || self.changed() {
            return;
        }
        self.busy = true;
        let api = self.client.clone();
        let path = if self.profile {
            "/api/my-profile"
        } else {
            "/api/organization"
        };
        run(
            cx,
            move || api.get::<Value>(path),
            |this, res, cx| {
                this.busy = false;
                match res {
                    Ok(d) => {
                        this.data = Some(d);
                        this.choice = this.initial();
                    }
                    Err(err) => {
                        this.data = None;
                        this.notice = err.to_string()
                    }
                }
                cx.notify();
            },
        );
    }
    fn target_label(&self, row: &Value) -> String {
        match self.kind {
            Kind::Account => format!("{} / {}", strv(row, "subject"), strv(row, "provider")),
            Kind::Manager => format!("{} / {}", strv(row, "code"), strv(row, "name")),
        }
    }
    fn person(&self, id: &str) -> String {
        list(self.mgmt(), "employees")
            .iter()
            .find(|e| strv(e, "id") == id)
            .map(|e| format!("{}  {}", strv(e, "employeeNo"), strv(e, "name")))
            .unwrap_or_else(|| id.to_owned())
    }
    fn save(&mut self, cx: &mut Context<Self>) {
        if self.busy || !self.changed() {
            return;
        }
        let row = self.target_row().unwrap();
        let data = json!({"kind":if self.kind==Kind::Manager{"manager"}else{"account"},"targetId":self.target,"employeeId":self.choice,"rowVersion":row["rowVersion"]});
        let data = self.cmd.body(data);
        let api = self.client.clone();
        self.busy = true;
        self.notice.clear();
        run(
            cx,
            move || api.post::<Value>("/api/organization", &data),
            |this, res, cx| {
                this.busy = false;
                match res {
                    Ok(_) => {
                        this.cmd.clear();
                        this.data = None;
                        this.notice = text(cx, "지정을 저장했습니다.", "Assignment saved.");
                        this.load(cx);
                    }
                    Err(error) => this.notice = error.to_string(),
                }
                cx.notify()
            },
        );
    }
}
impl Render for Directory {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let mut body = div()
            .id("directory-body")
            .size_full()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_4();
        let heading = if self.profile {
            text(cx, "기본 정보", "Basic information")
        } else {
            text(cx, "내 소속", "My organization")
        };
        let mut profile = panel(heading, cx);
        if let Some(data) = &self.data {
            let info = &data["self"];
            let emp = &info["employee"];
            if emp.is_null() {
                profile = profile.child(note(
                    &text(
                        cx,
                        "이 계정에 연결된 사원이 없습니다.",
                        "No employee is linked to this account.",
                    ),
                    cx,
                ));
            } else {
                profile = profile
                    .child(line(
                        text(cx, "사번", "Employee ID"),
                        strv(emp, "employeeNo").to_owned(),
                        cx,
                    ))
                    .child(line(
                        text(cx, "이름", "Name"),
                        strv(emp, "name").to_owned(),
                        cx,
                    ))
                    .child(line(
                        text(cx, "재직 상태", "Employment status"),
                        if strv(emp, "status") == "ACTIVE" {
                            text(cx, "재직", "Active")
                        } else {
                            text(cx, "휴직", "On leave")
                        },
                        cx,
                    ))
                    .child(line(
                        text(cx, "소속 조직", "Organization"),
                        strv(&info["organization"], "name").to_owned(),
                        cx,
                    ))
                    .child(line(
                        text(cx, "조직 책임자", "Manager"),
                        info["manager"]["name"]
                            .as_str()
                            .map(ToOwned::to_owned)
                            .unwrap_or_else(|| text(cx, "공석", "Vacant")),
                        cx,
                    ));
            }
        }
        body = body.child(profile);
        if !self.profile && self.client.can("org.manage") && self.mgmt().is_object() {
            let mut mgmt = panel(text(cx, "인사 기준정보 관리", "HR master data"), cx)
                .border_t_1()
                .border_color(palette(cx).line)
                .pt_4();
            if !self.changed() && !self.busy {
                let mut tabs = tools();
                for (kind, ko, en) in [
                    (Kind::Account, "계정 연결", "Account links"),
                    (Kind::Manager, "조직 책임자", "Organization managers"),
                ] {
                    let b = btn(ko, text(cx, ko, en), cx, move |this: &mut Self, _, cx| {
                        this.kind = kind;
                        this.target.clear();
                        this.choice = None;
                        this.targets_open = true;
                        this.picking = false;
                        this.notice.clear();
                        cx.notify()
                    });
                    tabs = tabs.child(if kind == self.kind {
                        b.bg(palette(cx).selected)
                    } else {
                        b
                    });
                }
                mgmt = mgmt.child(tabs);
            }
            if !self.target.is_empty() {
                let label = self
                    .target_row()
                    .map(|r| self.target_label(r))
                    .unwrap_or_default();
                mgmt = mgmt
                    .child(line(text(cx, "대상", "Target"), label, cx))
                    .child(line(
                        text(cx, "현재 연결", "Current assignment"),
                        self.initial()
                            .map(|id| self.person(&id))
                            .unwrap_or_else(|| text(cx, "미지정", "Unassigned")),
                        cx,
                    ))
                    .child(line(
                        text(cx, "지정할 사원", "New assignment"),
                        self.choice
                            .as_deref()
                            .map(|id| self.person(id))
                            .unwrap_or_else(|| text(cx, "미지정", "Unassigned")),
                        cx,
                    ));
            }
            if self.targets_open && !self.busy {
                let mut targets = div()
                    .id("directory-targets")
                    .max_h(px(240.))
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap_1();
                for row in self.targets() {
                    let id = strv(row, "id").to_owned();
                    let label = self.target_label(row);
                    targets = targets.child(btn(
                        key(&format!("target-{id}")),
                        label,
                        cx,
                        move |this: &mut Self, _, cx| {
                            this.target = id.clone();
                            this.choice = this.initial();
                            this.picking = false;
                            this.targets_open = false;
                            this.notice.clear();
                            cx.notify()
                        },
                    ));
                }
                mgmt = mgmt.child(targets);
            } else if !self.target.is_empty() && !self.busy {
                let mut controls = tools();
                if !self.changed() {
                    controls = controls.child(btn(
                        "target-select",
                        text(cx, "대상 선택", "Select target"),
                        cx,
                        |this: &mut Self, _, cx| {
                            this.targets_open = true;
                            this.picking = false;
                            cx.notify()
                        },
                    ));
                }
                if self
                    .target_row()
                    .is_some_and(|r| r.get("active").and_then(Value::as_bool) != Some(false))
                {
                    controls = controls.child(btn(
                        "candidate",
                        text(cx, "사원 선택", "Select employee"),
                        cx,
                        |this: &mut Self, _, cx| {
                            this.picking = !this.picking;
                            cx.notify()
                        },
                    ));
                }
                if self.choice.is_some() {
                    controls = controls.child(btn(
                        "unbind",
                        text(cx, "지정 해제", "Clear assignment"),
                        cx,
                        |this: &mut Self, _, cx| {
                            this.choice = None;
                            this.picking = false;
                            cx.notify()
                        },
                    ));
                }
                if self.changed() {
                    controls = controls
                        .child(btn(
                            "save-binding",
                            text(cx, "변경 저장", "Save changes"),
                            cx,
                            |this: &mut Self, _, cx| this.save(cx),
                        ))
                        .child(btn(
                            "reset-binding",
                            text(cx, "변경 취소", "Cancel changes"),
                            cx,
                            |this: &mut Self, _, cx| {
                                this.choice = this.initial();
                                this.picking = false;
                                this.notice.clear();
                                cx.notify()
                            },
                        ));
                }
                mgmt = mgmt.child(controls);
                if self.picking {
                    let target = self.target_row().unwrap();
                    let org = if self.kind == Kind::Manager {
                        strv(target, "id")
                    } else {
                        strv(target, "orgId")
                    };
                    let mut options = div()
                        .id("directory-candidates")
                        .max_h(px(240.))
                        .overflow_y_scroll()
                        .flex()
                        .flex_col()
                        .gap_1();
                    let mut count = 0;
                    for row in list(self.mgmt(), "employees")
                        .iter()
                        .filter(|e| strv(e, "orgId") == org && strv(e, "status") == "ACTIVE")
                    {
                        let id = strv(row, "id").to_owned();
                        if self.kind == Kind::Account
                            && list(self.mgmt(), "accounts").iter().any(|a| {
                                strv(a, "id") != self.target
                                    && strv(a, "provider") == strv(target, "provider")
                                    && strv(a, "employeeId") == id
                            })
                        {
                            continue;
                        }
                        count += 1;
                        options = options.child(btn(
                            key(&format!("candidate-{id}")),
                            self.person(&id),
                            cx,
                            move |this: &mut Self, _, cx| {
                                this.choice = Some(id.clone());
                                this.picking = false;
                                cx.notify()
                            },
                        ));
                    }
                    if count == 0 {
                        options = options.child(note(
                            &text(
                                cx,
                                "지정할 수 있는 재직 사원이 없습니다.",
                                "No eligible employee.",
                            ),
                            cx,
                        ))
                    }
                    mgmt = mgmt.child(options)
                }
            }
            body = body.child(mgmt);
        }
        if self.busy {
            body = body.child(note(&text(cx, "처리 중...", "Working..."), cx))
        } else if !self.changed() {
            body = body.child(tools().child(btn(
                "refresh-organization",
                text(cx, "새로고침", "Refresh"),
                cx,
                |this: &mut Self, _, cx| {
                    this.notice.clear();
                    this.load(cx)
                },
            )))
        }
        if !self.notice.is_empty() {
            body = body.child(note(&self.notice, cx))
        }
        body
    }
}
