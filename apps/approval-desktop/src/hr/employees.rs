use super::*;
use crate::native::{register_draft, run};
use gpui_component::{Disableable, checkbox::Checkbox};
use std::collections::{BTreeMap, BTreeSet};

#[path = "employee_files.rs"]
mod files;
#[path = "employee_grid.rs"]
mod grid;
type Edits = BTreeMap<String, Value>;
const PAGE: usize = 20;
const FIELDS: [(&str, &str, &str); 7] = [
    ("employeeNo", "사번", "Employee ID"),
    ("name", "이름", "Name"),
    ("position", "직책", "Job title"),
    ("hireDate", "입사일", "Hire date"),
    ("status", "상태", "Status"),
    ("email", "이메일", "Email"),
    ("monthlySalary", "월급", "Monthly salary"),
];
fn allowed(c: &Client, k: &str, write: bool) -> bool {
    let group = match k {
        "monthlySalary" => "salary",
        "email" => "contact",
        _ => return true,
    };
    c.me.fields
        .get(group)
        .is_some_and(|g| if write { g.read && g.write } else { g.read })
}
fn readval<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}
struct Editor {
    id: String,
    base: Value,
    fields: Vec<(&'static str, Entity<InputState>)>,
    status: String,
    new: bool,
}
impl Editor {
    fn new(
        base: Value,
        desired: &Value,
        new: bool,
        client: &Client,
        w: &mut Window,
        cx: &mut App,
    ) -> Self {
        let id = strv(&base, "id").to_owned();
        let fields = FIELDS
            .iter()
            .filter(|(k, _, _)| {
                *k != "status" && (*k != "employeeNo" || new) && allowed(client, k, true)
            })
            .map(|(k, _, _)| (*k, input(readval(desired, k), false, w, cx)))
            .collect();
        Self {
            id,
            base,
            fields,
            status: strv(desired, "status").to_owned(),
            new,
        }
    }
    fn values(&self, cx: &App) -> Value {
        let mut values = json!({"status":self.status});
        for (k, entity) in &self.fields {
            let s = entity.read(cx).value();
            values[*k] = if *k == "monthlySalary" && s.is_empty() {
                Value::Null
            } else {
                json!(s.as_str())
            };
        }
        if self.new {
            values["orgId"] = self.base["orgId"].clone();
            if values.get("email").is_none() {
                values["email"] = json!("")
            }
        }
        values
    }
    fn command(&self, cx: &App) -> Option<Value> {
        let mut values = self.values(cx);
        if self.new {
            return Some(json!({"kind":"insert","clientRowId":self.id,"values":values}));
        }
        values.as_object_mut()?.retain(|k, v| {
            Some(&*v) != self.base.get(k) && !(v.is_null() && self.base.get(k).is_none())
        });
        if values.as_object()?.is_empty() {
            None
        } else {
            Some(
                json!({"kind":"update","rowId":self.id,"rowVersion":self.base["rowVersion"],"values":values}),
            )
        }
    }
}
#[derive(Default)]
struct Batch {
    edits: Edits,
    undo: Vec<Edits>,
    redo: Vec<Edits>,
    command: Command,
}
impl Batch {
    fn stage(&mut self, id: String, change: Option<Value>) {
        let mut next = self.edits.clone();
        if let Some(change) = change {
            next.insert(id, change);
        } else {
            next.remove(&id);
        }
        if next != self.edits {
            self.undo.push(std::mem::replace(&mut self.edits, next));
            self.redo.clear();
        }
    }
    fn undo(&mut self) {
        if let Some(old) = self.undo.pop() {
            self.redo.push(std::mem::replace(&mut self.edits, old))
        }
    }
    fn redo(&mut self) {
        if let Some(next) = self.redo.pop() {
            self.undo.push(std::mem::replace(&mut self.edits, next))
        }
    }
    fn body(&mut self) -> Value {
        self.command
            .body(json!({"changes":self.edits.values().collect::<Vec<_>>() }))
    }
}
pub(super) struct Employees {
    client: Client,
    number: Entity<InputState>,
    name: Entity<InputState>,
    filter_status: String,
    filter_org: String,
    orgs: BTreeMap<String, String>,
    query: Value,
    offset: usize,
    sort_by: String,
    descending: bool,
    rows: Vec<Value>,
    count: usize,
    loaded: bool,
    detail: Option<Value>,
    selected: BTreeSet<String>,
    editor: Option<Editor>,
    bases: BTreeMap<String, Value>,
    batch: Batch,
    busy: bool,
    unknown: bool,
    notice: String,
    confirm: Option<String>,
    attachments: Vec<Value>,
    export: Option<Value>,
    export_cmd: Command,
    grid: grid::Grid,
    issues: BTreeMap<String, String>,
    conflicts: BTreeSet<String>,
    latest: BTreeMap<String, Value>,
}
impl Employees {
    pub fn new(client: Client, w: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut this = Self {
            client,
            number: input("", false, w, cx),
            name: input("", false, w, cx),
            filter_status: String::new(),
            filter_org: String::new(),
            orgs: BTreeMap::new(),
            query: json!({}),
            offset: 0,
            sort_by: "employeeNo".into(),
            descending: false,
            rows: vec![],
            count: 0,
            loaded: false,
            detail: None,
            selected: BTreeSet::new(),
            editor: None,
            bases: BTreeMap::new(),
            batch: Batch::default(),
            busy: false,
            unknown: false,
            notice: String::new(),
            confirm: None,
            attachments: vec![],
            export: None,
            export_cmd: Command::default(),
            grid: grid::Grid::new(w, cx),
            issues: BTreeMap::new(),
            conflicts: BTreeSet::new(),
            latest: BTreeMap::new(),
        };
        register_draft(cx, |x: &Self, cx| {
            let mut edits = x.batch.edits.clone();
            if let Some(e) = &x.editor {
                if let Some(v) = e.command(cx) {
                    edits.insert(e.id.clone(), v);
                }
            }
            let mut recovered = edits
                .values()
                .map(|v| v.get("values").unwrap_or(&v["kind"]).to_string())
                .collect::<Vec<_>>()
                .join("\n");
            if let Some(val) = x.grid.recovery(cx) {
                recovered.push_str("\n");
                recovered.push_str(&val);
            }
            recovered
        });
        this.fetch(cx);
        this
    }
    fn query_body(&self) -> Value {
        json!({"filters":self.query,"offset":self.offset,"limit":PAGE,"sort":[{"field":self.sort_by,"direction":if self.descending{"desc"}else{"asc"}}]})
    }
    fn search(&mut self, cx: &mut Context<Self>) {
        if self.busy || self.editor.is_some() || self.grid.editing() {
            return;
        }
        self.query = json!({});
        for (k, v) in [
            ("employeeNo", self.number.read(cx).value().to_string()),
            ("name", self.name.read(cx).value().to_string()),
            ("status", self.filter_status.clone()),
            ("orgId", self.filter_org.clone()),
        ] {
            if !v.trim().is_empty() {
                self.query[k] = json!(v.trim());
            }
        }
        self.offset = 0;
        self.selected.clear();
        self.fetch(cx)
    }
    fn fetch(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.loaded = false;
        self.grid.clear();
        self.rows.clear();
        self.detail = None;
        self.attachments.clear();
        self.confirm = None;
        self.selected.clear();
        let api = self.client.clone();
        let q = self.query_body();
        run(
            cx,
            move || api.post::<Value>("/api/employees/query", &q),
            |x, res, cx| {
                x.busy = false;
                match res {
                    Ok(v) => {
                        x.loaded = true;
                        x.rows = list(&v, "rows").to_vec();
                        x.count = v["cappedCount"].as_u64().unwrap_or(0) as usize;
                        for row in &x.rows {
                            x.orgs.insert(
                                strv(row, "orgId").to_owned(),
                                strv(row, "orgName").to_owned(),
                            );
                        }
                    }
                    Err(e) => x.notice = e.to_string(),
                }
                cx.notify()
            },
        )
    }
    fn open(&mut self, id: String, cx: &mut Context<Self>) {
        if self.busy || self.editor.is_some() || self.grid.editing() {
            return;
        }
        self.busy = true;
        self.detail = None;
        self.attachments.clear();
        self.confirm = None;
        self.notice.clear();
        let api = self.client.clone();
        run(
            cx,
            move || api.get::<Value>(&format!("/api/employees/{id}")),
            |x, res, cx| {
                x.busy = false;
                match res {
                    Ok(row) => {
                        x.detail = Some(row);
                        if x.client.can("file.download") {
                            x.files(cx)
                        }
                    }
                    Err(e) => x.notice = e.to_string(),
                }
                cx.notify()
            },
        )
    }
    fn edit(&mut self, new: bool, w: &mut Window, cx: &mut Context<Self>) {
        if self.busy || self.unknown {
            return;
        }
        let base = if new {
            let org = if !self.filter_org.is_empty() {
                Some(self.filter_org.as_str())
            } else {
                self.rows.first().map(|r| strv(r, "orgId"))
            };
            let Some(org) = org else {
                self.notice = text(
                    cx,
                    "조회된 조직을 먼저 선택하세요.",
                    "Select an organization from a search first.",
                );
                cx.notify();
                return;
            };
            json!({"id":Uuid::new_v4().to_string(),"orgId":org,"orgName":self.orgs.get(org),"status":"ACTIVE"})
        } else {
            let Some(row) = self.detail.clone() else {
                return;
            };
            row
        };
        self.edit_base(base, new, w, cx)
    }
    fn edit_base(&mut self, base: Value, new: bool, w: &mut Window, cx: &mut Context<Self>) {
        let base = if self.batch.edits.contains_key(strv(&base, "id")) {
            self.bases.get(strv(&base, "id")).cloned().unwrap_or(base)
        } else {
            base
        };
        let mut desired = base.clone();
        if let Some(change) = self.batch.edits.get(strv(&base, "id")) {
            if strv(change, "kind") == "delete" {
                return;
            }
            if let Some(values) = change["values"].as_object() {
                for (k, v) in values {
                    desired[k] = v.clone()
                }
            }
        }
        self.editor = Some(Editor::new(base, &desired, new, &self.client, w, cx));
        self.confirm = None;
        cx.notify()
    }
    fn stage(&mut self, cx: &mut Context<Self>) {
        let Some(e) = &self.editor else { return };
        let command = e.command(cx);
        if command.is_some()
            && self.batch.edits.len() >= 100
            && !self.batch.edits.contains_key(&e.id)
        {
            self.notice = text(
                cx,
                "변경은 100행까지 가능합니다.",
                "Up to 100 changed rows are supported.",
            );
            cx.notify();
            return;
        }
        self.bases.insert(e.id.clone(), e.base.clone());
        if !self.conflicts.contains(&e.id) {
            self.issues.remove(&e.id);
        }
        self.batch.stage(e.id.clone(), command);
        self.editor = None;
        self.notice.clear();
        cx.notify();
    }
    fn save(&mut self, cx: &mut Context<Self>) {
        if self.busy || self.batch.edits.is_empty() || self.grid.editing() {
            return;
        }
        let body = self.batch.body();
        self.issues.clear();
        self.conflicts.clear();
        self.latest.clear();
        let api = self.client.clone();
        self.busy = true;
        run(
            cx,
            move || api.post::<Value>("/api/employees/batch", &body),
            |x, res, cx| {
                x.busy = false;
                match res {
                    Ok(v) if v["ok"] == true => {
                        x.unknown = false;
                        x.batch = Batch::default();
                        x.bases.clear();
                        x.editor = None;
                        x.notice = text(cx, "변경을 저장했습니다.", "Changes saved.");
                        x.fetch(cx);
                    }
                    Ok(v) => x.notice = v.to_string(),
                    Err(e) => {
                        if let Some(batch) = e.batch_issues() {
                            for issue in &batch.row_errors {
                                let entry = x.issues.entry(issue.row_key.clone()).or_default();
                                if !entry.is_empty() {
                                    entry.push_str(" / ")
                                }
                                if let Some(field) = &issue.field {
                                    entry.push_str(field);
                                    entry.push_str(": ");
                                }
                                entry.push_str(&issue.message);
                            }
                            for conflict in &batch.conflicts {
                                x.conflicts.insert(conflict.row_id.clone());
                                x.issues.insert(
                                    conflict.row_id.clone(),
                                    format!(
                                        "{} {}",
                                        text(cx, "현재 버전", "Current version"),
                                        conflict.current_version
                                    ),
                                );
                            }
                        }
                        x.unknown = e.status().is_none() || e.status().is_some_and(|v| v >= 500);
                        x.notice = e.to_string();
                    }
                }
                cx.notify()
            },
        )
    }
    fn compare_conflict(&mut self, id: String, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let api = self.client.clone();
        let path = format!("/api/employees/{id}");
        self.busy = true;
        run(
            cx,
            move || api.get::<Value>(&path),
            move |this, res, cx| {
                this.busy = false;
                match res {
                    Ok(row) => {
                        this.latest.insert(id, row);
                    }
                    Err(e) => this.notice = e.to_string(),
                }
                cx.notify()
            },
        )
    }
    fn rebase(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(fresh) = self.latest.remove(id) else {
            return;
        };
        let Some(mut change) = self.batch.edits.get(id).cloned() else {
            return;
        };
        change["rowVersion"] = fresh["rowVersion"].clone();
        self.batch.stage(id.to_owned(), Some(change));
        self.bases.insert(id.into(), fresh);
        self.conflicts.remove(id);
        self.issues.remove(id);
        cx.notify();
    }
    fn export(&mut self, format: &'static str, selected: bool, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let payload = if selected {
            if self.selected.is_empty() {
                return;
            }
            json!({"selectedIds":self.selected,"format":format})
        } else {
            json!({"query":self.query_body(),"format":format})
        };
        let api = self.client.clone();
        let cmd = self.export_cmd.body(payload);
        self.busy = true;
        run(
            cx,
            move || api.post::<Value>("/api/exports", &cmd),
            move |x, res, cx| {
                x.busy = false;
                match res {
                    Ok(v) => {
                        x.export =
                            Some(json!({"id":v["jobId"],"status":v["status"],"format":format}));
                        x.export_cmd.clear();
                        x.notice.clear()
                    }
                    Err(e) => x.notice = e.to_string(),
                }
                cx.notify()
            },
        )
    }
    fn export_status(&mut self, cx: &mut Context<Self>) {
        let Some(job) = self.export.as_ref() else {
            return;
        };
        let url = format!("/api/exports/{}", strv(job, "id"));
        let api = self.client.clone();
        self.busy = true;
        run(
            cx,
            move || api.get::<Value>(&url),
            |x, res, cx| {
                x.busy = false;
                match res {
                    Ok(v) => x.export = Some(v),
                    Err(e) => x.notice = e.to_string(),
                }
                cx.notify()
            },
        )
    }
    fn files(&mut self, cx: &mut Context<Self>) {
        let Some(row) = &self.detail else { return };
        self.busy = true;
        let api = self.client.clone();
        let path = format!("/api/employees/{}/files", strv(row, "id"));
        run(
            cx,
            move || api.get::<Value>(&path),
            |x, res, cx| {
                x.busy = false;
                match res {
                    Ok(v) => x.attachments = list(&v, "rows").to_vec(),
                    Err(e) => x.notice = e.to_string(),
                }
                cx.notify()
            },
        )
    }
}
impl Employees {
    fn render_edit(&self, cx: &mut Context<Self>) -> Div {
        let e = self.editor.as_ref().unwrap();
        let mut box_ = panel(
            if e.new {
                text(cx, "사원 추가", "Add employee")
            } else {
                text(cx, "사원 수정", "Edit employee")
            },
            cx,
        );
        box_ = box_.child(line(
            text(cx, "소속 조직", "Organization"),
            strv(&e.base, "orgName").to_owned(),
            cx,
        ));
        if !e.new {
            box_ = box_.child(line(
                text(cx, "사번", "Employee ID"),
                strv(&e.base, "employeeNo").to_owned(),
                cx,
            ))
        }
        for pair in e.fields.chunks(2) {
            let mut row = tools();
            for (k, input) in pair {
                let def = FIELDS.iter().find(|(f, _, _)| f == k).unwrap();
                row = row.child(field(text(cx, def.1, def.2), input, self.busy, cx));
            }
            box_ = box_.child(row)
        }
        let mut status = tools().child(note(&text(cx, "재직 상태", "Employment status"), cx));
        for (k, ko, en) in [("ACTIVE", "재직", "Active"), ("LEAVE", "휴직", "On leave")] {
            let b = btn(k, text(cx, ko, en), cx, move |x: &mut Self, _, cx| {
                if let Some(e) = &mut x.editor {
                    e.status = k.into();
                    cx.notify()
                }
            });
            status = status.child(if e.status == k {
                b.bg(palette(cx).selected)
            } else {
                b
            });
        }
        box_.child(status).child(
            tools()
                .child(btn(
                    "stage-employee",
                    text(cx, "변경 목록에 적용", "Stage changes"),
                    cx,
                    |x: &mut Self, _, cx| x.stage(cx),
                ))
                .child(btn(
                    "cancel-employee",
                    text(cx, "편집 취소", "Cancel edit"),
                    cx,
                    |x: &mut Self, _, cx| {
                        x.editor = None;
                        cx.notify()
                    },
                )),
        )
    }
    fn render_batch(&self, cx: &mut Context<Self>) -> Div {
        let box_ = panel(
            format!(
                "{}  {}",
                text(cx, "저장할 변경", "Staged changes"),
                self.batch.edits.len()
            ),
            cx,
        );
        let mut rows = div()
            .id("staged-employees")
            .max_h(px(190.))
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_1();
        for (id, c) in &self.batch.edits {
            let Some(base) = self.bases.get(id) else {
                continue;
            };
            let kind = strv(c, "kind");
            let name = strv(&c["values"], "name");
            let name = if name.is_empty() {
                strv(base, "name")
            } else {
                name
            };
            let label = format!(
                "{}   {}",
                match kind {
                    "insert" => text(cx, "추가", "Add"),
                    "delete" => text(cx, "삭제 예정", "Delete"),
                    _ => text(cx, "수정", "Edit"),
                },
                name
            );
            if kind == "delete" || self.unknown {
                rows = rows.child(label)
            } else {
                let base = base.clone();
                let new = kind == "insert";
                rows = rows.child(btn(
                    key(&format!("staged-{id}")),
                    label,
                    cx,
                    move |x: &mut Self, w, cx| {
                        if !x.busy {
                            x.edit_base(base.clone(), new, w, cx)
                        }
                    },
                ))
            }
        }
        for (id, issue) in self
            .issues
            .iter()
            .filter(|(id, _)| self.batch.edits.contains_key(*id))
        {
            let number = self
                .bases
                .get(id)
                .map(|r| strv(r, "employeeNo"))
                .unwrap_or("");
            rows = rows.child(
                div()
                    .text_color(palette(cx).danger)
                    .child(format!("{number}  {issue}")),
            );
            if self.conflicts.contains(id) && !self.busy {
                if let Some(latest) = self.latest.get(id) {
                    if let Some(values) = self.batch.edits[id]["values"].as_object() {
                        for (k, desired) in values {
                            let cap = FIELDS
                                .iter()
                                .find(|(f, _, _)| *f == k)
                                .map(|(_, ko, en)| text(cx, ko, en))
                                .unwrap_or_else(|| k.to_owned());
                            rows = rows.child(format!(
                                "{cap}   {}: {}   /   {}: {}",
                                text(cx, "현재 값", "Current"),
                                strv(latest, k),
                                text(cx, "변경안", "Proposed"),
                                desired.as_str().unwrap_or("")
                            ));
                        }
                    }
                    let target = id.clone();
                    rows = rows.child(btn(
                        key(&format!("rebase-{id}")),
                        text(cx, "최신 버전에 변경 적용", "Apply draft to latest version"),
                        cx,
                        move |x: &mut Self, _, cx| x.rebase(&target, cx),
                    ));
                } else {
                    let target = id.clone();
                    rows = rows.child(btn(
                        key(&format!("compare-{id}")),
                        text(cx, "최신 값 비교", "Compare latest values"),
                        cx,
                        move |x: &mut Self, _, cx| x.compare_conflict(target.clone(), cx),
                    ));
                }
            }
        }
        let mut actions = tools();
        if !self.busy {
            if !self.batch.edits.is_empty() {
                actions = actions.child(btn(
                    "batch-save",
                    text(
                        cx,
                        if self.unknown {
                            "저장 결과 확인"
                        } else {
                            "일괄 저장"
                        },
                        if self.unknown {
                            "Check save result"
                        } else {
                            "Save batch"
                        },
                    ),
                    cx,
                    |x: &mut Self, _, cx| x.save(cx),
                ));
            }
            if !self.unknown && !self.batch.undo.is_empty() {
                actions = actions.child(btn(
                    "batch-undo",
                    text(cx, "실행 취소", "Undo"),
                    cx,
                    |x: &mut Self, _, cx| {
                        x.batch.undo();
                        cx.notify()
                    },
                ));
            }
            if !self.unknown && !self.batch.redo.is_empty() {
                actions = actions.child(btn(
                    "batch-redo",
                    text(cx, "다시 실행", "Redo"),
                    cx,
                    |x: &mut Self, _, cx| {
                        x.batch.redo();
                        cx.notify()
                    },
                ));
            }
        }
        box_.child(rows).child(actions)
    }
    fn render_detail(&self, row: &Value, cx: &mut Context<Self>) -> Div {
        let mut box_ = panel(
            format!("{}    {}", strv(row, "employeeNo"), strv(row, "name")),
            cx,
        )
        .border_t_1()
        .border_color(palette(cx).line)
        .pt_3()
        .child(line(
            text(cx, "소속 조직", "Organization"),
            strv(row, "orgName").to_owned(),
            cx,
        ));
        for (k, ko, en) in FIELDS.into_iter().skip(2) {
            if allowed(&self.client, k, false) && row.get(k).is_some() {
                let v = strv(row, k);
                box_ = box_.child(line(
                    text(cx, ko, en),
                    if k == "status" {
                        if v == "ACTIVE" {
                            text(cx, "재직", "Active")
                        } else {
                            text(cx, "휴직", "On leave")
                        }
                    } else {
                        v.to_owned()
                    },
                    cx,
                ));
            }
        }
        let mut actions = tools();
        if !self.busy && !self.unknown {
            if self.client.can("emp.update") {
                actions = actions.child(btn(
                    "edit",
                    text(cx, "사원 수정", "Edit employee"),
                    cx,
                    |x: &mut Self, w, cx| x.edit(false, w, cx),
                ));
            }
            if self.client.can("emp.delete") {
                actions = actions.child(btn(
                    "delete-row",
                    text(cx, "삭제 예정으로 표시", "Mark for deletion"),
                    cx,
                    |x: &mut Self, _, cx| {
                        let row = x.detail.as_ref().unwrap();
                        let id = strv(row, "id").to_owned();
                        if !x.batch.edits.contains_key(&id) && x.batch.edits.len() >= 100 {
                            return;
                        }
                        x.bases.entry(id.clone()).or_insert_with(|| row.clone());
                        x.batch.stage(
                            id.clone(),
                            Some(
                                json!({"kind":"delete","rowId":id,"rowVersion":row["rowVersion"]}),
                            ),
                        );
                        cx.notify()
                    },
                ));
            }
            if self.client.can("file.upload") {
                actions = actions.child(btn(
                    "upload",
                    text(cx, "파일 첨부", "Attach a file"),
                    cx,
                    |x: &mut Self, _, cx| x.upload(cx),
                ));
            }
        }
        box_ = box_.child(actions);
        if self.client.can("file.download") {
            box_ = box_.child(note(&text(cx, "첨부파일", "Attachments"), cx));
            if self.attachments.is_empty() {
                box_ = box_.child(note(
                    &text(cx, "첨부파일이 없습니다.", "No attachments."),
                    cx,
                ))
            }
            for f in &self.attachments {
                let id = strv(f, "id").to_owned();
                let name = strv(f, "originalName").to_owned();
                let state = strv(f, "state");
                let state_label = match state {
                    "AVAILABLE" => text(cx, "다운로드 가능", "Available"),
                    "QUARANTINED" => text(cx, "검사 대기", "Quarantined"),
                    "DELETE_PENDING" => text(cx, "삭제 중", "Deleting"),
                    _ => state.to_owned(),
                };
                let mut item = tools().child(format!("{name}   /   {state_label}"));
                if !self.busy && state == "AVAILABLE" {
                    let url = format!("/api/files/{id}/content");
                    let file_name = name.clone();
                    item = item.child(btn(
                        key(&format!("download-{id}")),
                        text(cx, "다운로드", "Download"),
                        cx,
                        move |x: &mut Self, _, cx| x.download(url.clone(), file_name.clone(), cx),
                    ));
                }
                if !self.busy && self.client.can("file.delete") && state != "DELETE_PENDING" {
                    if self.confirm.as_deref() == Some(&id) {
                        let x_id = id.clone();
                        item = item
                            .child(btn(
                                key(&format!("confirm-file-{id}")),
                                text(cx, "삭제 확인", "Confirm deletion"),
                                cx,
                                move |x: &mut Self, _, cx| x.remove_file(&x_id, cx),
                            ))
                            .child(btn(
                                "cancel-file",
                                text(cx, "취소", "Cancel"),
                                cx,
                                |x: &mut Self, _, cx| {
                                    x.confirm = None;
                                    cx.notify()
                                },
                            ));
                    } else {
                        let x_id = id.clone();
                        item = item.child(btn(
                            key(&format!("delete-file-{id}")),
                            text(cx, "삭제", "Delete"),
                            cx,
                            move |x: &mut Self, _, cx| {
                                x.confirm = Some(x_id.clone());
                                cx.notify()
                            },
                        ));
                    }
                }
                box_ = box_.child(item)
            }
        }
        box_
    }
}
fn employee_columns(values: [String; 4]) -> Div {
    div()
        .w_full()
        .min_w_0()
        .grid()
        .grid_cols(4)
        .gap_x_2()
        .px_2()
        .children(values.map(|value| div().min_w_0().child(value)))
}

impl Render for Employees {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let show_detail = !self.grid.active && self.editor.is_none() && self.detail.is_some();
        let mut body = div()
            .id(if show_detail {
                "employee-detail"
            } else {
                "employees-body"
            })
            .size_full()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_3();
        if !self.notice.is_empty() {
            body = body.child(note(&self.notice, cx))
        }
        if self.editor.is_some() {
            return body.child(self.render_edit(cx));
        }
        if show_detail && let Some(row) = &self.detail {
            if !self.busy {
                body = body.child(tools().child(btn(
                    "back-to-employees",
                    text(cx, "사원 목록으로", "Back to employees"),
                    cx,
                    |x: &mut Self, _, cx| {
                        x.detail = None;
                        x.attachments.clear();
                        x.confirm = None;
                        cx.notify();
                    },
                )));
            }
            return body.child(self.render_detail(row, cx));
        }
        let mut search = tools()
            .child(field(
                text(cx, "사번", "Employee ID"),
                &self.number,
                self.busy,
                cx,
            ))
            .child(field(text(cx, "이름", "Name"), &self.name, self.busy, cx));
        if !self.busy {
            search = search.child(btn(
                "search-employees",
                text(cx, "조회", "Search"),
                cx,
                |x: &mut Self, _, cx| x.search(cx),
            ))
        }
        body = body.child(search);
        let mut filters = tools();
        for (k, ko, en) in [
            ("", "전체 상태", "All statuses"),
            ("ACTIVE", "재직", "Active"),
            ("LEAVE", "휴직", "On leave"),
        ] {
            let b = btn(ko, text(cx, ko, en), cx, move |x: &mut Self, _, cx| {
                if !x.busy {
                    x.filter_status = k.into();
                    x.search(cx)
                }
            });
            filters = filters.child(if k == self.filter_status {
                b.bg(palette(cx).selected)
            } else {
                b
            })
        }
        if !self.orgs.is_empty() {
            filters = filters.child(btn(
                "all-orgs",
                text(cx, "전체 조직", "All organizations"),
                cx,
                |x: &mut Self, _, cx| {
                    if !x.busy {
                        x.filter_org.clear();
                        x.search(cx)
                    }
                },
            ));
            for (id, name) in &self.orgs {
                let id = id.clone();
                let active = self.filter_org == id;
                let b = btn(
                    key(&format!("filter-{id}")),
                    name.clone(),
                    cx,
                    move |x: &mut Self, _, cx| {
                        if !x.busy {
                            x.filter_org = id.clone();
                            x.search(cx)
                        }
                    },
                );
                filters = filters.child(if active {
                    b.bg(palette(cx).selected)
                } else {
                    b
                });
            }
        }
        body = body.child(filters);
        if self.busy {
            body = body.child(note(&text(cx, "처리 중...", "Working..."), cx))
        }
        if !self.batch.edits.is_empty() || !self.batch.redo.is_empty() {
            body = body.child(self.render_batch(cx));
        }
        let mut actions = tools().child(note(
            &format!(
                "{} {}   /   {} {}",
                text(cx, "전체", "Total"),
                self.count,
                text(cx, "선택", "Selected"),
                self.selected.len()
            ),
            cx,
        ));
        if !self.busy && !self.unknown && !self.grid.editing() && self.client.can("emp.create") {
            actions = actions.child(btn(
                "new-employee",
                text(cx, "사원 추가", "Add employee"),
                cx,
                |x: &mut Self, w, cx| x.edit(true, w, cx),
            ));
        }
        if self.client.can("emp.export") && !self.busy {
            for format in ["xlsx", "pdf"] {
                actions = actions.child(btn(
                    key(&format!("export-{format}")),
                    format!("{} {}", text(cx, "목록", "List"), format.to_uppercase()),
                    cx,
                    move |x: &mut Self, _, cx| x.export(format, false, cx),
                ));
                if !self.selected.is_empty() {
                    actions = actions.child(btn(
                        key(&format!("sel-export-{format}")),
                        format!("{} {}", text(cx, "선택", "Selected"), format.to_uppercase()),
                        cx,
                        move |x: &mut Self, _, cx| x.export(format, true, cx),
                    ));
                }
            }
        }
        if !self.busy && !self.grid.editing() {
            actions = actions.child(btn(
                "employee-grid-mode",
                if self.grid.active {
                    text(cx, "목록 보기", "List view")
                } else {
                    text(cx, "표 편집 및 복사", "Table and clipboard")
                },
                cx,
                |x: &mut Self, _, cx| {
                    x.grid.active = !x.grid.active;
                    x.grid.clear();
                    cx.notify()
                },
            ));
        }
        body = body.child(actions);
        if let Some(v) = &self.export {
            let mut job = tools().child(format!(
                "{}   {}   {}",
                text(cx, "출력 작업", "Export"),
                strv(v, "format").to_uppercase(),
                strv(v, "status")
            ));
            if !self.busy {
                if strv(v, "status") == "SUCCEEDED" {
                    let path = format!("/api/exports/{}/content", strv(v, "id"));
                    let name = format!("employee-roster.{}", strv(v, "format"));
                    job = job.child(btn(
                        "export-download",
                        text(cx, "출력물 다운로드", "Download export"),
                        cx,
                        move |x: &mut Self, _, cx| x.download(path.clone(), name.clone(), cx),
                    ));
                } else {
                    job = job.child(btn(
                        "export-status",
                        text(cx, "상태 새로고침", "Refresh status"),
                        cx,
                        |x: &mut Self, _, cx| x.export_status(cx),
                    ));
                }
            }
            body = body.child(job)
        }
        if self.loaded && self.rows.is_empty() {
            body = body.child(note(
                &text(cx, "조회 결과가 없습니다.", "No matching employees."),
                cx,
            ));
        }
        if self.grid.active {
            body = body.child(self.sheet(cx));
        } else {
            let p = palette(cx);
            let pick_column = || {
                div()
                    .w_12()
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
            };
            let header = div()
                .flex()
                .items_center()
                .flex_none()
                .py_2()
                .border_b_1()
                .border_color(p.line)
                .text_sm()
                .font_weight(FontWeight::SEMIBOLD)
                .child(pick_column().child(text(cx, "선택", "Select")))
                .child(div().flex_1().min_w_0().child(employee_columns([
                    text(cx, "사번", "Employee ID"),
                    text(cx, "이름", "Name"),
                    text(cx, "조직", "Organization"),
                    text(cx, "직급", "Position"),
                ])));
            let mut rows = div()
                .id("employee-table")
                .max_h(px(350.))
                .overflow_y_scroll();
            for row in &self.rows {
                let id = strv(row, "id").to_owned();
                let select = id.clone();
                let open = id.clone();
                let checkbox = Checkbox::new(key(&format!("pick-{id}")))
                    .checked(self.selected.contains(&id))
                    .disabled(self.busy)
                    .on_click(cx.listener(move |this, checked: &bool, _, cx| {
                        if *checked {
                            this.selected.insert(select.clone());
                        } else {
                            this.selected.remove(&select);
                        }
                        cx.notify();
                    }));
                let details = div()
                    .id(key(&format!("employee-{id}")))
                    .tab_index(0)
                    .min_w_0()
                    .flex_1()
                    .min_h(crate::ui::row_height(cx))
                    .flex()
                    .items_center()
                    .py_1()
                    .hover(|s| s.bg(p.selected))
                    .focus(|s| s.bg(p.selected).text_color(p.accent))
                    .on_click(cx.listener(move |this, _, _, cx| this.open(open.clone(), cx)))
                    .child(employee_columns(
                        ["employeeNo", "name", "orgName", "position"]
                            .map(|field| strv(row, field).to_owned()),
                    ));
                rows = rows.child(
                    div()
                        .flex()
                        .items_center()
                        .border_b_1()
                        .border_color(p.line)
                        .child(pick_column().child(checkbox))
                        .child(details),
                );
            }
            body = body.child(
                div()
                    .flex_none()
                    .flex()
                    .flex_col()
                    .child(header)
                    .child(rows),
            );
        }
        let mut pages = tools().child(note(
            &format!("{} {}", text(cx, "페이지", "Page"), self.offset / PAGE + 1),
            cx,
        ));
        if !self.busy && !self.grid.editing() && self.offset > 0 {
            pages = pages.child(btn(
                "prev-employees",
                text(cx, "이전", "Previous"),
                cx,
                |x: &mut Self, _, cx| {
                    x.offset = x.offset.saturating_sub(PAGE);
                    x.fetch(cx)
                },
            ));
        }
        if !self.busy
            && !self.grid.editing()
            && self.offset + PAGE < self.count
            && self.offset + PAGE <= 10000
        {
            pages = pages.child(btn(
                "next-employees",
                text(cx, "다음", "Next"),
                cx,
                |x: &mut Self, _, cx| {
                    x.offset += PAGE;
                    x.fetch(cx)
                },
            ));
        }
        for (k, ko, en) in [
            ("employeeNo", "사번순", "ID"),
            ("name", "이름순", "Name"),
            ("hireDate", "입사일순", "Hire date"),
        ] {
            pages = pages.child(btn(
                key(&format!("sort-{k}")),
                if self.sort_by == k {
                    format!(
                        "{} {}",
                        text(cx, ko, en),
                        if self.descending { "↓" } else { "↑" }
                    )
                } else {
                    text(cx, ko, en)
                },
                cx,
                move |x: &mut Self, _, cx| {
                    if !x.busy && !x.grid.editing() {
                        if x.sort_by == k {
                            x.descending = !x.descending
                        } else {
                            x.sort_by = k.into();
                            x.descending = false
                        }
                        x.offset = 0;
                        x.fetch(cx)
                    }
                },
            ));
        }
        body = body.child(pages);
        if let Some(row) = &self.detail {
            body = body.child(self.render_detail(row, cx))
        }
        body
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn batch_undo_redo_and_replay() {
        let mut b = Batch::default();
        b.stage(
            "r".into(),
            Some(json!({"kind":"update","rowId":"r","rowVersion":4,"values":{"name":"A"}})),
        );
        let saved = b.body();
        assert_eq!(b.body(), saved);
        b.undo();
        assert!(b.edits.is_empty());
        b.redo();
        assert_eq!(b.body(), saved);
    }
}
#[cfg(test)]
mod live {
    use super::*;
    use crate::api::{Api, Failure};
    use std::time::Duration;

    fn account(name: &str) -> Client {
        assert_eq!(
            std::env::var("AX_APPROVALS_PROFILE").as_deref(),
            Ok("benchmark")
        );
        assert_eq!(
            std::env::var("AX_WORKSPACE_TEST_PORT").as_deref(),
            Ok("3197")
        );
        let api = Api::new();
        let session = api
            .login(name, &std::env::var("LOCAL_FIXTURE_PASSWORD").unwrap())
            .unwrap();
        Client::connect(api, session).unwrap()
    }
    fn batch(c: &Client, changes: Value) -> Value {
        let payload = json!({"requestId":Uuid::new_v4(),"changes":changes});
        let a = c.post::<Value>("/api/employees/batch", &payload).unwrap();
        assert_eq!(
            a,
            c.post::<Value>("/api/employees/batch", &payload).unwrap()
        );
        a
    }

    #[test]
    #[ignore = "requires the isolated AX fixture server at port 3197 with worker"]
    fn employee_write_file_export_and_delete_roundtrip() {
        let c = account("hr-admin");
        let query = json!({"filters":{},"offset":0,"limit":1,"sort":[]});
        let rows = c.post::<Value>("/api/employees/query", &query).unwrap();
        let org = rows["rows"][0]["orgId"].as_str().unwrap();
        let employee_no = format!(
            "N-{}",
            &Uuid::new_v4().simple().to_string()[..12].to_uppercase()
        );
        let insert = batch(
            &c,
            json!([{"kind":"insert","clientRowId":"native-1","values":{"employeeNo":employee_no,"name":"네이티브 시험 사원","orgId":org,"position":"테스트","hireDate":"2026-11-29","status":"ACTIVE","email":"","monthlySalary":"123456"}}]),
        );
        assert_eq!(insert["ok"], true);
        let id = insert["idMap"][0]["rowId"].as_str().unwrap();
        let detail_url = format!("/api/employees/{id}");
        let old = c.get::<Value>(&detail_url).unwrap();
        let original_ver = old["rowVersion"].clone();
        let update = json!([{"kind":"update","rowId":id,"rowVersion":original_ver,"values":{"position":"수정 완료"}}]);
        assert_eq!(batch(&c, update.clone())["ok"], true);
        let conflict = c
            .post::<Value>(
                "/api/employees/batch",
                &json!({"requestId":Uuid::new_v4(),"changes":update}),
            )
            .unwrap_err();
        assert_eq!(conflict.status(), Some(409));
        let changed = c.get::<Value>(&detail_url).unwrap();
        assert_eq!(changed["position"], "수정 완료");
        let fileurl = format!("{detail_url}/files");
        let testfile = std::env::temp_dir().join(format!("gpui-{}.png", Uuid::new_v4()));
        let data = include_bytes!("../../../../tests/fixtures/local-allowed.png");
        std::fs::write(&testfile, data).unwrap();
        let (body, mime) = files::multipart(&testfile).unwrap();
        std::fs::remove_file(&testfile).unwrap();
        let file = c.upload::<Value>(&fileurl, body, &mime).unwrap();
        assert_eq!(file["state"], "AVAILABLE");
        let fid = strv(&file, "fileId");
        assert!(
            list(&c.get::<Value>(&fileurl).unwrap(), "rows")
                .iter()
                .any(|row| strv(row, "id") == fid)
        );
        assert_eq!(c.bytes(&format!("/api/files/{fid}/content")).unwrap(), data);
        c.delete::<Value>(&format!("/api/files/{fid}")).unwrap();
        for fmt in ["xlsx", "pdf"] {
            let job = c
                .post::<Value>(
                    "/api/exports",
                    &json!({"requestId":Uuid::new_v4(),"format":fmt,"selectedIds":[id]}),
                )
                .unwrap();
            let path = format!("/api/exports/{}", strv(&job, "jobId"));
            let mut done = false;
            for _ in 0..90 {
                let state = c.get::<Value>(&path).unwrap();
                match strv(&state, "status") {
                    "SUCCEEDED" => {
                        done = true;
                        break;
                    }
                    "PENDING" | "RUNNING" => std::thread::sleep(Duration::from_millis(700)),
                    other => panic!("Export status {other}"),
                }
            }
            assert!(done, "Export timed out");
            let bytes = c.bytes(&(path + "/content")).unwrap();
            assert!(if fmt == "pdf" {
                bytes.starts_with(b"%PDF")
            } else {
                bytes.starts_with(b"PK")
            });
        }
        assert_eq!(
            batch(
                &c,
                json!([{"kind":"delete","rowId":id,"rowVersion":changed["rowVersion"]}])
            )["ok"],
            true
        );
        assert_eq!(c.get::<Value>(&detail_url).unwrap_err().status(), Some(404));
        c.api.logout(&c.session).unwrap();
    }

    #[test]
    #[ignore = "requires an isolated AX fixture server at port 3197"]
    fn education_and_authorized_organization_roundtrip() {
        let c = account("hr-admin");
        let directory = c.get::<Value>("/api/organization").unwrap();
        assert_eq!(directory["self"]["employee"]["employeeNo"], "E001");
        let org = list(&directory["management"], "organizations")
            .iter()
            .find(|o| o["managerEmployeeId"].is_string())
            .unwrap();
        let command = json!({"kind":"manager","requestId":Uuid::new_v4(),"targetId":org["id"],"employeeId":org["managerEmployeeId"],"rowVersion":org["rowVersion"]});
        let result = c.post::<Value>("/api/organization", &command).unwrap();
        assert_eq!(
            result,
            c.post::<Value>("/api/organization", &command).unwrap()
        );
        let req = c.get::<Value>("/api/requests").unwrap();
        let course = &list(&req, "courses")[1];
        let cmd = json!({"requestId":Uuid::new_v4(),"courseId":course["id"],"reason":"네이티브 HR 포팅 격리 검증"});
        let saved = c.post::<Value>("/api/requests", &cmd).unwrap();
        assert_eq!(saved, c.post::<Value>("/api/requests", &cmd).unwrap());
        let path = format!("/api/requests/{}", strv(&saved, "id"));
        assert_eq!(c.get::<Value>(&path).unwrap()["reason"], cmd["reason"]);
        let review = c.get::<Value>(&format!("{path}/review")).unwrap();
        assert_eq!(list(&review, "steps").len(), 2);
        let submit = json!({"requestId":Uuid::new_v4(),"rowVersion":review["rowVersion"],"reviewToken":review["reviewToken"]});
        let receipt = c.post::<Value>(&format!("{path}/submit"), &submit).unwrap();
        assert_eq!(
            receipt,
            c.post::<Value>(&format!("{path}/submit"), &submit).unwrap()
        );
        assert_eq!(
            c.get::<Value>(&format!("/api/approvals/{}", strv(&receipt, "id")))
                .unwrap()["education"]["reason"],
            cmd["reason"]
        );
        let m = account("org-manager");
        assert!(m.get::<Value>("/api/organization").unwrap()["management"].is_null());
        assert!(matches!(
            m.post::<Value>("/api/organization", &command),
            Err(Failure::Denied)
        ));
        let rows = m
            .post::<Value>("/api/employees/query", &json!({"filters":{},"limit":20}))
            .unwrap();
        assert!(
            rows["rows"]
                .as_array()
                .unwrap()
                .iter()
                .all(|r| r.get("monthlySalary").is_none())
        );
        for auth in [m, c] {
            auth.api.logout(&auth.session).unwrap();
        }
    }
}
