use crate::{
    native::{self, Client},
    ui::{button, palette, text},
};
use gpui::{App, Context, Entity, FontWeight, Render, SharedString, Window, div, prelude::*};
use gpui_component::{
    IndexPath,
    input::{Input, InputEvent, InputState},
    select::{SearchableVec, Select, SelectEvent, SelectItem, SelectState},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use uuid::Uuid;

#[derive(Clone, PartialEq, Eq, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Rule {
    label: String,
    source: String,
    employee_id: Option<String>,
}
const MANAGER: &str = "ORG_MANAGER_OF_APPLICANT";
const NAMED: &str = "NAMED_EMPLOYEE";
#[derive(Clone, Deserialize)]
struct Version {
    kind: String,
    revision: i64,
    steps: Vec<Rule>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Employee {
    id: String,
    name: String,
    employee_no: String,
}
#[derive(Deserialize)]
struct Account {
    id: String,
    subject: String,
    issuer: String,
}
#[derive(Deserialize)]
struct Directory {
    policies: Vec<Version>,
    employees: Vec<Employee>,
    applicants: Vec<Account>,
}
#[derive(Deserialize)]
struct PreviewLine {
    label: String,
    name: String,
}
#[derive(Clone)]
struct Choice {
    id: String,
    title: SharedString,
}
impl SelectItem for Choice {
    type Value = String;
    fn title(&self) -> SharedString {
        self.title.clone()
    }
    fn value(&self) -> &String {
        &self.id
    }
}
type Picker = SelectState<SearchableVec<Choice>>;

fn picker(
    options: Vec<Choice>,
    selected: Option<&str>,
    window: &mut Window,
    cx: &mut Context<Policies>,
) -> Entity<Picker> {
    let index = selected
        .and_then(|id| options.iter().position(|o| o.id == id))
        .map(|i| IndexPath::default().row(i));
    cx.new(|cx| SelectState::new(SearchableVec::new(options), index, window, cx).searchable(true))
}
struct Editor {
    label: Entity<InputState>,
    original_label: String,
    source: String,
    employee: Entity<Picker>,
}
impl Editor {
    fn rule(&self, cx: &App) -> Rule {
        Rule {
            label: self.label.read(cx).value().to_string(),
            source: self.source.clone(),
            employee_id: if self.source == NAMED {
                self.employee.read(cx).selected_value().cloned()
            } else {
                None
            },
        }
    }
}
struct Form {
    revision: i64,
    original: Vec<Rule>,
    rows: Vec<Editor>,
    applicant: Entity<Picker>,
    preview: Option<Preview>,
    pending: Option<Value>,
}
struct Preview {
    args: Value,
    applicant: String,
    line: Vec<PreviewLine>,
}
impl Form {
    fn rules(&self, cx: &App) -> Vec<Rule> {
        self.rows.iter().map(|r| r.rule(cx)).collect()
    }
    fn args(&self, kind: &str, cx: &App) -> Value {
        json!({"kind":kind,"revision":self.revision,"steps":self.rules(cx)})
    }
    fn recovery(&self, cx: &App) -> String {
        if self.rules(cx) == self.original {
            return String::new();
        }
        let raw = self
            .rows
            .iter()
            .filter_map(|r| {
                let v = r.label.read(cx).value();
                (v.as_ref() != r.original_label && !v.is_empty()).then(|| v.to_string())
            })
            .collect::<Vec<_>>()
            .join("\n");
        if raw.is_empty() {
            text(cx, "결재 단계 설정 변경", "Approval step changes")
        } else {
            raw
        }
    }
}

pub struct Policies {
    client: Client,
    directory: Option<Directory>,
    kind: String,
    forms: HashMap<String, Form>,
    busy: bool,
    error: Option<String>,
    confirm_reload: bool,
    applied: bool,
    visit: u64,
}
impl Policies {
    pub fn new(client: Client, cx: &mut Context<Self>) -> Self {
        native::register_draft(cx, |this: &Self, cx| {
            this.forms
                .values()
                .map(|f| f.recovery(cx))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n")
        });
        let mut this = Self {
            client,
            directory: None,
            kind: "education".into(),
            forms: HashMap::new(),
            busy: false,
            error: None,
            confirm_reload: false,
            applied: false,
            visit: super::visit(native::Route::Policies, cx),
        };
        this.load(cx);
        this
    }
    fn load(&mut self, cx: &mut Context<Self>) {
        if self.busy || !self.client.can("approval.policy.manage") {
            return;
        }
        self.busy = true;
        self.error = None;
        let api = self.client.clone();
        native::run(
            cx,
            move || api.get::<Directory>("/api/approval-policies"),
            |s, res, cx| {
                s.busy = false;
                match res {
                    Ok(d) => {
                        s.forms
                            .retain(|_, f| f.pending.is_some() || !f.recovery(cx).is_empty());
                        s.directory = Some(d)
                    }
                    Err(e) => {
                        s.directory = None;
                        s.error = Some(e.message())
                    }
                }
                cx.notify();
            },
        );
        cx.notify();
    }
    fn make_editor(
        rule: &Rule,
        employees: &[Employee],
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Editor {
        let choices = employees
            .iter()
            .map(|e| Choice {
                id: e.id.clone(),
                title: format!("{}  {}", e.employee_no, e.name).into(),
            })
            .collect();
        let employee = picker(choices, rule.employee_id.as_deref(), window, cx);
        let label = cx.new(|cx| InputState::new(window, cx).default_value(rule.label.clone()));
        cx.subscribe(&label, |s, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                s.invalidate(cx)
            }
        })
        .detach();
        cx.subscribe(
            &employee,
            |s, _, _: &SelectEvent<SearchableVec<Choice>>, cx| s.invalidate(cx),
        )
        .detach();
        Editor {
            label,
            employee,
            original_label: rule.label.clone(),
            source: rule.source.clone(),
        }
    }
    fn invalidate(&mut self, cx: &mut Context<Self>) {
        if let Some(form) = self.forms.get_mut(&self.kind) {
            form.preview = None;
        }
        self.error = None;
        self.applied = false;
        cx.notify();
    }
    fn ensure_form(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.forms.contains_key(&self.kind) {
            return;
        }
        let Some(dir) = &self.directory else { return };
        let Some(policy) = dir.policies.iter().find(|p| p.kind == self.kind) else {
            return;
        };
        let rows = policy
            .steps
            .iter()
            .map(|r| Self::make_editor(r, &dir.employees, window, cx))
            .collect();
        let choices = dir
            .applicants
            .iter()
            .map(|a| Choice {
                id: a.id.clone(),
                title: format!(
                    "{}   /   {}",
                    a.subject,
                    if a.issuer == "local-password" {
                        "Password"
                    } else {
                        a.issuer.as_str()
                    }
                )
                .into(),
            })
            .collect();
        let applicant = picker(choices, None, window, cx);
        cx.subscribe(
            &applicant,
            |s, _, _: &SelectEvent<SearchableVec<Choice>>, cx| s.invalidate(cx),
        )
        .detach();
        self.forms.insert(
            self.kind.clone(),
            Form {
                revision: policy.revision,
                original: policy.steps.clone(),
                rows,
                applicant,
                preview: None,
                pending: None,
            },
        );
    }
    fn modify(&mut self, cx: &mut Context<Self>, edit: impl FnOnce(&mut Vec<Editor>)) {
        if self.busy {
            return;
        }
        if let Some(form) = self.forms.get_mut(&self.kind) {
            if form.pending.is_some() {
                return;
            }
            edit(&mut form.rows);
        }
        self.invalidate(cx)
    }
    fn preview(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let Some(f) = self.forms.get_mut(&self.kind) else {
            return;
        };
        if f.pending.is_some() {
            return;
        }
        f.preview = None;
        let Some(id) = f.applicant.read(cx).selected_value().cloned() else {
            self.error = Some(text(
                cx,
                "미리볼 신청 계정을 선택하세요.",
                "Select an applicant to preview.",
            ));
            cx.notify();
            return;
        };
        let rules = f.rules(cx);
        if !valid(&rules) {
            self.error = Some(text(
                cx,
                "단계 이름, 지정 사원과 중복된 결재 기준을 확인하세요.",
                "Check step names, assigned employees and duplicate rules.",
            ));
            cx.notify();
            return;
        }
        let args = f.args(&self.kind, cx);
        let mut request = args.clone();
        request["applicantId"] = id.clone().into();
        self.busy = true;
        self.error = None;
        let api = self.client.clone();
        let kind = self.kind.clone();
        native::run(
            cx,
            move || api.post::<Vec<PreviewLine>>("/api/approval-policies/preview", &request),
            move |s, res, cx| {
                s.busy = false;
                match res {
                    Ok(line) => {
                        if let Some(form) = s.forms.get_mut(&kind) {
                            form.preview = Some(Preview {
                                args,
                                applicant: id,
                                line,
                            })
                        }
                    }
                    Err(e) => {
                        if matches!(e.status(), Some(401 | 403)) {
                            s.directory = None;
                        }
                        s.error = Some(e.message())
                    }
                }
                cx.notify();
            },
        );
        cx.notify();
    }
    fn publish(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let Some(f) = self.forms.get_mut(&self.kind) else {
            return;
        };
        let body = if let Some(pending) = &f.pending {
            pending.clone()
        } else {
            let args = f.args(&self.kind, cx);
            let valid = f.preview.as_ref().is_some_and(|p| {
                p.args == args && Some(&p.applicant) == f.applicant.read(cx).selected_value()
            });
            if !valid {
                self.error = Some(text(
                    cx,
                    "결재선을 다시 미리보세요.",
                    "Preview the current approval route first.",
                ));
                cx.notify();
                return;
            }
            let mut body = args;
            body["requestId"] = Uuid::new_v4().to_string().into();
            f.pending = Some(body.clone());
            body
        };
        let api = self.client.clone();
        let kind = self.kind.clone();
        self.busy = true;
        self.error = None;
        native::run(
            cx,
            move || api.post::<Value>("/api/approval-policies", &body),
            move |s, res, cx| {
                s.busy = false;
                match res {
                    Ok(_) => {
                        s.forms.remove(&kind);
                        s.applied = true;
                        s.directory = None;
                        s.load(cx);
                    }
                    Err(e) => {
                        if let Some(f) = s.forms.get_mut(&kind) {
                            if e.status()
                                .is_some_and(|c| (400..500).contains(&c) && c != 408)
                            {
                                f.pending = None;
                                f.preview = None
                            }
                        }
                        if matches!(e.status(), Some(401 | 403)) {
                            s.directory = None;
                        }
                        s.error = Some(e.message());
                    }
                }
                cx.notify();
            },
        );
        cx.notify();
    }
}

fn valid(rules: &[Rule]) -> bool {
    if rules.is_empty() || rules.len() > 20 {
        return false;
    }
    let mut manager = false;
    let mut employees = std::collections::HashSet::new();
    rules.iter().all(|r| {
        let label = r.label.trim();
        if label.is_empty() || label.encode_utf16().count() > 60 {
            return false;
        }
        match r.source.as_str() {
            MANAGER => r.employee_id.is_none() && !std::mem::replace(&mut manager, true),
            NAMED => r
                .employee_id
                .as_ref()
                .is_some_and(|id| !id.is_empty() && employees.insert(id)),
            _ => false,
        }
    })
}

impl Render for Policies {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let visit = super::visit(native::Route::Policies, cx);
        if !self.busy && visit != 0 && visit != self.visit {
            self.visit = visit;
            self.load(cx);
        }
        let p = palette(cx);
        let mut page = div()
            .id("policy-content")
            .size_full()
            .overflow_y_scroll()
            .p_4()
            .flex()
            .flex_col()
            .gap_3()
            .text_color(p.text);
        if !self.client.can("approval.policy.manage") {
            return page.child(text(
                cx,
                "결재선 관리 권한이 없습니다.",
                "No permission to manage approval policies.",
            ));
        }
        let mut bar = div().flex().items_center().gap_2();
        for (i, (key, ko, en)) in [
            ("education", "교육 신청", "Training"),
            ("purchase", "구매요청", "Purchasing"),
        ]
        .into_iter()
        .enumerate()
        {
            let mut b = button(
                ("policy-kind", i),
                text(cx, ko, en),
                cx.listener(move |s, _, _, cx| {
                    if !s.busy && s.kind != key {
                        s.kind = key.to_owned();
                        s.confirm_reload = false;
                        s.applied = false;
                        s.error = None;
                        cx.notify()
                    }
                }),
            );
            if self.kind == key {
                b = b.bg(p.selected).text_color(p.accent)
            }
            bar = bar.child(b);
        }
        if !self.busy {
            bar = bar.child(button(
                "policy-reload",
                text(cx, "최신 버전 다시 조회", "Reload current version"),
                cx.listener(|s, _, _, cx| {
                    if s.forms.get(&s.kind).is_some_and(|f| f.pending.is_some()) {
                        return;
                    }
                    if s.forms
                        .get(&s.kind)
                        .is_some_and(|f| !f.recovery(cx).is_empty())
                    {
                        s.confirm_reload = true;
                        cx.notify();
                    } else {
                        s.forms.remove(&s.kind);
                        s.load(cx);
                    }
                }),
            ));
        }
        page = page.child(bar);
        if self.confirm_reload {
            page = page.child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_2()
                    .child(text(
                        cx,
                        "이 업무의 편집값을 지우고 최신 결재선을 불러올까요?",
                        "Discard edits to this policy and reload?",
                    ))
                    .child(button(
                        "policy-keep",
                        text(cx, "계속 편집", "Keep editing"),
                        cx.listener(|s, _, _, cx| {
                            s.confirm_reload = false;
                            cx.notify()
                        }),
                    ))
                    .child(button(
                        "policy-discard",
                        text(cx, "버리고 조회", "Discard and reload"),
                        cx.listener(|s, _, _, cx| {
                            s.confirm_reload = false;
                            s.forms.remove(&s.kind);
                            s.load(cx)
                        }),
                    )),
            );
        }
        if self.applied {
            page = page.child(text(cx, "새 버전을 적용했습니다.", "New version applied."))
        }
        if let Some(e) = &self.error {
            page = page.child(div().text_color(p.danger).child(e.clone()))
        }
        if self.busy {
            page = page.child(div().text_sm().text_color(p.muted).child(text(
                cx,
                "처리 중...",
                "Loading...",
            )))
        }
        self.ensure_form(window, cx);
        let Some(dir) = &self.directory else {
            return page;
        };
        let Some(active) = dir.policies.iter().find(|r| r.kind == self.kind) else {
            return page;
        };
        let Some(form) = self.forms.get(&self.kind) else {
            return page;
        };
        let blocked = self.busy || form.pending.is_some();
        let mut current = div()
            .p_3()
            .border_1()
            .border_color(p.line)
            .rounded_md()
            .bg(p.panel)
            .flex()
            .flex_col()
            .gap_1()
            .child(div().font_weight(FontWeight::SEMIBOLD).child(format!(
                "{}   v{}",
                text(cx, "현재 적용 중", "Current version"),
                active.revision
            )));
        if active.revision != form.revision {
            page=page.child(div().text_color(p.danger).child(text(cx,"편집 중 새 버전이 적용됐습니다. 입력을 확인한 후 최신 버전을 다시 조회하세요.","The policy changed while editing. Review your input and reload the current version.")));
        }
        if active.steps.is_empty() {
            current = current.child(text(
                cx,
                "결재선이 설정되지 않았습니다.",
                "No approval route configured.",
            ))
        }
        for (i, step) in active.steps.iter().enumerate() {
            let who = if step.source == MANAGER {
                text(cx, "조직 책임자", "Organization manager")
            } else {
                dir.employees
                    .iter()
                    .find(|e| Some(&e.id) == step.employee_id.as_ref())
                    .map(|e| format!("{}  {}", e.employee_no, e.name))
                    .unwrap_or_else(|| text(cx, "지정 사원 확인 필요", "Check assignee"))
            };
            current = current.child(format!("{}. {}   /   {}", i + 1, step.label, who));
        }
        page = page
            .child(current)
            .child(div().font_weight(FontWeight::SEMIBOLD).child(text(
                cx,
                "새 버전 편집",
                "Edit new version",
            )));
        for (i, step) in form.rows.iter().enumerate() {
            let mut row = div()
                .flex()
                .flex_col()
                .gap_2()
                .py_2()
                .flex_shrink_0()
                .border_b_1()
                .border_color(p.line)
                .child(div().text_sm().text_color(p.muted).child(format!(
                    "{}  {}",
                    i + 1,
                    text(cx, "단계 이름", "Step name")
                )))
                .child(Input::new(&step.label).disabled(blocked));
            let mut controls = div().flex().items_center().flex_wrap().gap_2();
            for (idx, (source, ko, en)) in [
                (MANAGER, "조직 책임자", "Organization manager"),
                (NAMED, "지정 사원", "Named employee"),
            ]
            .into_iter()
            .enumerate()
            {
                let selected = step.source == source;
                let mut b = button(
                    ("rule-source", i * 2 + idx),
                    text(cx, ko, en),
                    cx.listener(move |s, _, _, cx| {
                        s.modify(cx, |rows| {
                            rows[i].source = source.into();
                        })
                    }),
                );
                if selected {
                    b = b.bg(p.selected).text_color(p.accent)
                }
                controls = controls.child(b);
            }
            if !blocked {
                if i > 0 {
                    controls = controls.child(button(
                        ("up", i),
                        text(cx, "위로", "Move up"),
                        cx.listener(move |s, _, _, cx| s.modify(cx, |r| r.swap(i, i - 1))),
                    ))
                }
                if i + 1 < form.rows.len() {
                    controls = controls.child(button(
                        ("down", i),
                        text(cx, "아래로", "Move down"),
                        cx.listener(move |s, _, _, cx| s.modify(cx, |r| r.swap(i, i + 1))),
                    ))
                }
                controls = controls.child(button(
                    ("remove", i),
                    text(cx, "단계 삭제", "Remove"),
                    cx.listener(move |s, _, _, cx| {
                        s.modify(cx, |r| {
                            r.remove(i);
                        })
                    }),
                ));
            }
            row = row.child(controls);
            if step.source == NAMED {
                row = row.child(
                    Select::new(&step.employee)
                        .placeholder(text(cx, "사원 선택", "Select employee"))
                        .disabled(blocked),
                );
            }
            page = page.child(row);
        }
        if !blocked && form.rows.len() < 20 {
            page = page.child(div().flex().child(button(
                "new-step",
                text(cx, "단계 추가", "Add step"),
                cx.listener(|s, _, w, cx| {
                    if let Some(dir) = &s.directory {
                        let rule = Rule {
                            label: "".into(),
                            source: NAMED.into(),
                            employee_id: None,
                        };
                        let row = Self::make_editor(&rule, &dir.employees, w, cx);
                        s.modify(cx, |r| r.push(row));
                    }
                }),
            )));
        }
        page = page
            .child(div().text_sm().text_color(p.muted).child(text(
                cx,
                "미리볼 신청 계정",
                "Applicant for preview",
            )))
            .child(
                Select::new(&form.applicant)
                    .placeholder(text(cx, "계정 선택", "Select account"))
                    .disabled(blocked),
            );
        if !blocked {
            page = page.child(div().flex().child(button(
                "preview-policy",
                text(cx, "결재선 미리보기", "Preview route"),
                cx.listener(|s, _, _, cx| s.preview(cx)),
            )));
        }
        if let Some(preview) = &form.preview {
            page = page.child(div().font_weight(FontWeight::SEMIBOLD).child(text(
                cx,
                "적용할 결재선",
                "Proposed approval route",
            )));
            for (i, step) in preview.line.iter().enumerate() {
                page = page.child(format!("{}. {}   /   {}", i + 1, step.label, step.name));
            }
            page = page.child(div().text_sm().text_color(p.muted).child(text(
                cx,
                "이후 새로 상신하는 문서에 적용합니다.",
                "Applies to new submissions only.",
            )));
            if !self.busy {
                page = page.child(div().flex().child(button(
                    "apply-policy",
                    if form.pending.is_some() {
                        text(cx, "같은 요청으로 결과 확인", "Check previous request")
                    } else {
                        text(cx, "새 버전 적용", "Apply new version")
                    },
                    cx.listener(|s, _, _, cx| s.publish(cx)),
                )));
            }
        }
        page
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_version_editor_steps_before_preview() {
        let mgr = Rule {
            label: "Manager".into(),
            source: MANAGER.into(),
            employee_id: None,
        };
        let emp = Rule {
            label: "Reviewer".into(),
            source: NAMED.into(),
            employee_id: Some("person".into()),
        };
        assert!(!valid(&[]));
        assert!(!valid(&[mgr.clone(), mgr.clone()]));
        assert!(!valid(&[emp.clone(), emp.clone()]));
        assert!(valid(&[mgr, emp.clone()]));
        assert!(!valid(&[Rule {
            employee_id: None,
            ..emp.clone()
        }]));
        assert!(!valid(&[Rule {
            label: " ".into(),
            ..emp
        }]));
    }
    #[test]
    #[ignore = "isolated fixture on localhost:3197 only"]
    fn real_policy_preview_publish_replay_and_stale_revision() {
        let admin = super::super::documents::tests::account("hr-admin");
        let before = admin.get::<Directory>("/api/approval-policies").unwrap();
        let v = before
            .policies
            .iter()
            .find(|p| p.kind == "education")
            .unwrap();
        let owner = before
            .applicants
            .iter()
            .find(|a| a.subject == "hr-admin" && a.issuer == "local-password")
            .unwrap();
        let mut body = json!({"kind":v.kind,"revision":v.revision,"steps":v.steps});
        let mut preview = body.clone();
        preview["applicantId"] = owner.id.clone().into();
        assert_eq!(
            admin
                .post::<Vec<PreviewLine>>("/api/approval-policies/preview", &preview)
                .unwrap()
                .len(),
            v.steps.len()
        );
        body["requestId"] = Uuid::new_v4().to_string().into();
        // Reapply the identical education steps only; no business rule is changed.
        let first = admin
            .post::<Value>("/api/approval-policies", &body)
            .unwrap();
        assert_eq!(first["revision"], v.revision + 1);
        assert_eq!(
            admin
                .post::<Value>("/api/approval-policies", &body)
                .unwrap(),
            first
        );
        body["requestId"] = Uuid::new_v4().to_string().into();
        let stale = admin
            .post::<Value>("/api/approval-policies", &body)
            .unwrap_err();
        assert_eq!(stale.status(), Some(409));
        let employee = super::super::documents::tests::account("org-manager");
        assert_eq!(
            employee
                .get::<Value>("/api/approval-policies")
                .unwrap_err()
                .status(),
            Some(403)
        );
    }
}
