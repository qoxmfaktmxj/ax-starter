use super::*;
use chrono::{Duration, NaiveDate};
use gpui::Focusable;
use gpui::{ClipboardItem, FocusHandle, KeyDownEvent, MouseButton};
type Point = (usize, usize);
#[derive(Clone, Copy)]
struct Range {
    a: Point,
    b: Point,
}
impl Range {
    fn bounds(self) -> (usize, usize, usize, usize) {
        (
            self.a.0.min(self.b.0),
            self.a.1.min(self.b.1),
            self.a.0.max(self.b.0),
            self.a.1.max(self.b.1),
        )
    }
    fn contains(self, p: Point) -> bool {
        let (t, l, b, r) = self.bounds();
        p.0 >= t && p.0 <= b && p.1 >= l && p.1 <= r
    }
}
pub(super) struct Grid {
    pub(super) active: bool,
    range: Option<Range>,
    drag: bool,
    fill: Option<Range>,
    focus: FocusHandle,
    cell_input: Entity<InputState>,
    entered: Option<Point>,
}
impl Grid {
    pub(super) fn new(w: &mut Window, cx: &mut Context<Employees>) -> Self {
        Self {
            active: false,
            range: None,
            drag: false,
            fill: None,
            focus: cx.focus_handle(),
            cell_input: input("", false, w, cx),
            entered: None,
        }
    }
    pub(super) fn editing(&self) -> bool {
        self.entered.is_some()
    }
    pub(super) fn clear(&mut self) {
        self.range = None;
        self.drag = false;
        self.fill = None;
        self.entered = None;
    }
    pub(super) fn recovery(&self, cx: &App) -> Option<String> {
        self.entered
            .map(|_| self.cell_input.read(cx).value().to_string())
    }
}
const COLUMNS: [(&str, &str, &str); 8] = [
    ("employeeNo", "사번", "Employee ID"),
    ("name", "이름", "Name"),
    ("orgName", "조직", "Organization"),
    ("hireDate", "입사일", "Hire date"),
    ("position", "직책", "Job title"),
    ("status", "상태", "Status"),
    ("email", "이메일", "Email"),
    ("monthlySalary", "월급", "Salary"),
];
fn quote(s: &str) -> String {
    if s.contains(['\t', '\r', '\n', '"']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_owned()
    }
}
fn parse_clipboard(s: &str) -> Result<Vec<Vec<String>>, ()> {
    if s.len() > 512 * 1024 {
        return Err(());
    }
    let mut rows = vec![];
    let mut row = vec![];
    let mut text = String::new();
    let mut quoted = false;
    let mut closed = false;
    let mut it = s.chars().peekable();
    let mut terminated = false;
    while let Some(c) = it.next() {
        terminated = false;
        if quoted {
            if c == '"' {
                if it.peek() == Some(&'"') {
                    it.next();
                    text.push('"')
                } else {
                    quoted = false;
                    closed = true
                }
            } else {
                text.push(c)
            };
            continue;
        }
        if c == '\t' {
            row.push(std::mem::take(&mut text));
            closed = false;
        } else if c == '\n' || c == '\r' {
            if c == '\r' && it.peek() == Some(&'\n') {
                it.next();
            }
            row.push(std::mem::take(&mut text));
            rows.push(std::mem::take(&mut row));
            closed = false;
            terminated = true;
        } else if closed {
            return Err(());
        } else if c == '"' && text.is_empty() {
            quoted = true
        } else {
            text.push(c)
        }
        if rows.len() > 100 || row.len() > 8 {
            return Err(());
        }
    }
    if quoted {
        return Err(());
    }
    if !terminated {
        row.push(text);
        rows.push(row)
    }
    if rows.is_empty() || rows.iter().any(|r| r.len() != rows[0].len()) {
        Err(())
    } else {
        Ok(rows)
    }
}
fn cents(value: &str) -> Option<i128> {
    let (whole, frac) = value.split_once('.').unwrap_or((value, ""));
    if whole.is_empty()
        || whole.len() > 16
        || !whole.bytes().all(|b| b.is_ascii_digit())
        || frac.len() > 2
        || !frac.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some(
        whole.parse::<i128>().ok()? * 100
            + match frac.len() {
                0 => 0,
                1 => frac.parse::<i128>().ok()? * 10,
                _ => frac.parse::<i128>().ok()?,
            },
    )
}
fn fill_value(values: &[String], i: usize, field: &str) -> String {
    let repeated = || values[i % values.len()].clone();
    if i < values.len() {
        return repeated();
    }
    if field == "hireDate" {
        let Some(dates) = values
            .iter()
            .map(|v| NaiveDate::parse_from_str(v, "%Y-%m-%d").ok())
            .collect::<Option<Vec<_>>>()
        else {
            return repeated();
        };
        let delta = dates.get(1).map_or(1, |d| (*d - dates[0]).num_days());
        if dates.windows(2).any(|d| (d[1] - d[0]).num_days() != delta) {
            return repeated();
        }
        return dates[0]
            .checked_add_signed(Duration::days(delta * i as i64))
            .map(|v| v.format("%Y-%m-%d").to_string())
            .unwrap_or_else(repeated);
    }
    if field == "monthlySalary" {
        let Some(nums) = values.iter().map(|v| cents(v)).collect::<Option<Vec<_>>>() else {
            return repeated();
        };
        let delta = nums.get(1).map_or(0, |v| v - nums[0]);
        if nums.windows(2).any(|p| p[1] - p[0] != delta) {
            return repeated();
        }
        let n = nums[0] + delta * i as i128;
        if n < 0 {
            return format!("-{}.{:02}", (-n) / 100, (-n) % 100);
        }
        if n % 100 == 0 {
            return (n / 100).to_string();
        }
        return format!("{}.{:02}", n / 100, n % 100)
            .trim_end_matches('0')
            .to_owned();
    }
    repeated()
}
impl Employees {
    fn columns(&self) -> Vec<(&'static str, &'static str, &'static str)> {
        COLUMNS
            .iter()
            .copied()
            .filter(|(k, _, _)| allowed(&self.client, k, false))
            .collect()
    }
    fn read_cell(&self, p: Point) -> String {
        let col = self.columns()[p.1].0;
        let row = &self.rows[p.0];
        let id = strv(row, "id");
        self.batch
            .edits
            .get(id)
            .and_then(|v| v["values"].get(col))
            .unwrap_or(&row[col])
            .as_str()
            .unwrap_or("")
            .to_owned()
    }
    fn writable(&self, p: Point) -> bool {
        let col = self.columns()[p.1].0;
        let id = strv(&self.rows[p.0], "id");
        self.grid.active
            && self.client.can("emp.update")
            && !matches!(col, "employeeNo" | "orgName")
            && allowed(&self.client, col, true)
            && !self
                .batch
                .edits
                .get(id)
                .is_some_and(|v| v["kind"] == "delete")
            && !self.unknown
            && !self.busy
    }
    fn update_cells(&mut self, values: Vec<(Point, String)>, cx: &mut Context<Self>) -> bool {
        if values.is_empty() {
            return false;
        }
        if values.iter().any(|(p, _)| !self.writable(*p)) {
            self.notice = text(
                cx,
                "읽기 전용 셀이 포함되어 있습니다.",
                "The range contains a read-only cell.",
            );
            cx.notify();
            return false;
        }
        let mut next = self.batch.edits.clone();
        let cols = self.columns();
        for ((ri, ci), mut val) in values {
            let row = &self.rows[ri];
            let id = strv(row, "id").to_owned();
            let col = cols[ci].0;
            let base = if self.batch.edits.contains_key(&id) {
                self.bases.get(&id).unwrap_or(row)
            } else {
                row
            };
            if col == "status" {
                val = match val.as_str() {
                    "ACTIVE" | "재직" | "Active" => "ACTIVE".into(),
                    "LEAVE" | "휴직" | "On leave" => "LEAVE".into(),
                    _ => {
                        self.notice = text(
                            cx,
                            "상태에는 재직 또는 휴직을 입력하세요.",
                            "Use Active or On leave for status.",
                        );
                        cx.notify();
                        return false;
                    }
                }
            }
            let value = if col == "monthlySalary" && val.is_empty() {
                Value::Null
            } else {
                json!(val)
            };
            let patch = next.entry(id.clone()).or_insert_with(
                || json!({"kind":"update","rowId":id,"rowVersion":base["rowVersion"],"values":{}}),
            );
            if value == base[col] {
                patch["values"].as_object_mut().unwrap().remove(col);
            } else {
                patch["values"][col] = value;
            }
            if patch["values"].as_object().is_some_and(|v| v.is_empty()) {
                next.remove(&id);
            }
        }
        if next.len() > 100 {
            self.notice = text(
                cx,
                "변경은 100행까지 가능합니다.",
                "Up to 100 changed rows are supported.",
            );
            cx.notify();
            return false;
        }
        for row in &self.rows {
            let id = strv(row, "id");
            if next.contains_key(id) && !self.batch.edits.contains_key(id) {
                self.bases.insert(id.to_owned(), row.clone());
            }
        }
        if next != self.batch.edits {
            self.batch
                .undo
                .push(std::mem::replace(&mut self.batch.edits, next));
            self.batch.redo.clear();
        }
        self.notice.clear();
        cx.notify();
        true
    }
    fn copy_cells(&self, cx: &mut Context<Self>) {
        let Some(sel) = self.grid.range else { return };
        let (t, l, b, r) = sel.bounds();
        let tsv = (t..=b)
            .map(|i| {
                (l..=r)
                    .map(|j| quote(&self.read_cell((i, j))))
                    .collect::<Vec<_>>()
                    .join("\t")
            })
            .collect::<Vec<_>>()
            .join("\r\n");
        cx.write_to_clipboard(ClipboardItem::new_string(tsv))
    }
    fn paste_cells(&mut self, cx: &mut Context<Self>) {
        let Some(range) = self.grid.range else { return };
        let Some(raw) = cx.read_from_clipboard().and_then(|v| v.text()) else {
            return;
        };
        let Ok(matrix) = parse_clipboard(&raw) else {
            self.notice = text(
                cx,
                "같은 열 수의 표 데이터를 복사하세요.",
                "Copy a rectangular range.",
            );
            cx.notify();
            return;
        };
        let (t, l, b, r) = range.bounds();
        let (mut h, mut w) = (matrix.len(), matrix[0].len());
        let single = h == 1 && w == 1;
        if single {
            h = b - t + 1;
            w = r - l + 1
        } else if (t, l) != (b, r) && (h != b - t + 1 || w != r - l + 1) {
            self.notice = text(
                cx,
                "복사한 표와 선택 범위의 크기가 다릅니다.",
                "Clipboard and selection sizes differ.",
            );
            cx.notify();
            return;
        }
        if t + h > self.rows.len() || l + w > self.columns().len() {
            self.notice = text(
                cx,
                "붙여넣을 범위가 페이지를 벗어납니다.",
                "Paste would exceed this page.",
            );
            cx.notify();
            return;
        }
        let mut values = Vec::new();
        for y in 0..h {
            for x in 0..w {
                values.push((
                    (t + y, l + x),
                    matrix[if single { 0 } else { y }][if single { 0 } else { x }].clone(),
                ))
            }
        }
        self.update_cells(values, cx);
    }
    fn finish_fill(&mut self, cx: &mut Context<Self>) {
        self.grid.drag = false;
        let Some(seed) = self.grid.fill.take() else {
            return;
        };
        let Some(end) = self.grid.range else { return };
        let (t, l, b, r) = seed.bounds();
        let (_, _, eb, er) = end.bounds();
        let cols = self.columns();
        let mut changes = Vec::new();
        if eb > b && er == r {
            for col in l..=r {
                let vals = (t..=b)
                    .map(|row| self.read_cell((row, col)))
                    .collect::<Vec<_>>();
                for row in b + 1..=eb {
                    changes.push(((row, col), fill_value(&vals, row - t, cols[col].0)))
                }
            }
        } else if er > r && eb == b {
            let kind = |c: usize| match cols[c].0 {
                "hireDate" => "date",
                "monthlySalary" => "decimal",
                "status" => "enum",
                _ => "text",
            };
            if (l..=er).any(|c| kind(c) != kind(l)) {
                self.notice = text(
                    cx,
                    "같은 종류의 열만 가로 채우기할 수 있습니다.",
                    "Horizontal fill requires columns of the same type.",
                );
                self.grid.range = Some(seed);
                cx.notify();
                return;
            }
            for row in t..=b {
                let vals = (l..=r)
                    .map(|col| self.read_cell((row, col)))
                    .collect::<Vec<_>>();
                for col in r + 1..=er {
                    changes.push(((row, col), fill_value(&vals, col - l, cols[col].0)))
                }
            }
        }
        if !changes.is_empty() && !self.update_cells(changes, cx) {
            self.grid.range = Some(seed);
            cx.notify()
        }
    }
    fn grid_keys(&mut self, e: &KeyDownEvent, win: &mut Window, cx: &mut Context<Self>) {
        if self.busy || self.grid.entered.is_some() {
            return;
        }
        let Some(sel) = self.grid.range else { return };
        if e.keystroke.modifiers.control {
            match e.keystroke.key.as_str() {
                "c" => self.copy_cells(cx),
                "v" => self.paste_cells(cx),
                "z" if !self.unknown => self.batch.undo(),
                "y" if !self.unknown => self.batch.redo(),
                _ => return,
            }
        } else {
            let (mut y, mut x) = sel.b;
            match e.keystroke.key.as_str() {
                "left" => x = x.saturating_sub(1),
                "right" => x = (x + 1).min(self.columns().len() - 1),
                "up" => y = y.saturating_sub(1),
                "down" => y = (y + 1).min(self.rows.len() - 1),
                "enter" => {
                    self.start_cell(sel.b, win, cx);
                    return;
                }
                _ => return,
            }
            let now = (y, x);
            self.grid.range = Some(Range {
                a: if e.keystroke.modifiers.shift {
                    sel.a
                } else {
                    now
                },
                b: now,
            });
        }
        cx.stop_propagation();
        cx.notify()
    }
    fn start_cell(&mut self, p: Point, w: &mut Window, cx: &mut Context<Self>) {
        if !self.writable(p) {
            return;
        }
        self.grid.entered = Some(p);
        let val = self.read_cell(p);
        self.grid
            .cell_input
            .update(cx, |i, cx| i.set_value(val, w, cx));
        self.grid.cell_input.read(cx).focus_handle(cx).focus(w);
        cx.notify()
    }
    pub(super) fn sheet(&self, cx: &mut Context<Self>) -> Div {
        let colors = palette(cx);
        let cols = self.columns();
        let mut out = div().flex().flex_col().gap_2();
        let mut actions = tools().child(btn(
            "copy-cells",
            text(cx, "범위 복사", "Copy range"),
            cx,
            |x: &mut Self, _, cx| x.copy_cells(cx),
        ));
        if self.client.can("emp.update") && !self.busy && !self.unknown {
            actions = actions.child(btn(
                "paste-cells",
                text(cx, "붙여넣기", "Paste"),
                cx,
                |x: &mut Self, _, cx| x.paste_cells(cx),
            ));
        }
        if !self.busy && !self.grid.editing() {
            if let Some(range) = self.grid.range {
                let id = strv(&self.rows[range.b.0], "id").to_owned();
                let open_id = id.clone();
                actions = actions.child(btn(
                    "grid-detail",
                    text(cx, "선택 행 상세", "Selected row details"),
                    cx,
                    move |x: &mut Self, _, cx| x.open(open_id.clone(), cx),
                ));
                actions = actions.child(btn(
                    "grid-pick",
                    text(cx, "출력 선택 전환", "Toggle export selection"),
                    cx,
                    move |x: &mut Self, _, cx| {
                        if !x.selected.remove(&id) {
                            x.selected.insert(id.clone());
                        }
                        cx.notify()
                    },
                ));
            }
        }
        out = out.child(actions);
        if let Some(p) = self.grid.entered {
            out = out.child(
                tools()
                    .child(field(
                        text(cx, cols[p.1].1, cols[p.1].2),
                        &self.grid.cell_input,
                        false,
                        cx,
                    ))
                    .child(btn(
                        "apply-cell",
                        text(cx, "셀 적용", "Apply cell"),
                        cx,
                        |x: &mut Self, w, cx| {
                            let p = x.grid.entered.unwrap();
                            let value = x.grid.cell_input.read(cx).value().to_string();
                            if x.update_cells(vec![(p, value)], cx) {
                                x.grid.entered = None;
                                x.grid.focus.focus(w);
                                cx.notify()
                            }
                        },
                    ))
                    .child(btn(
                        "cancel-cell",
                        text(cx, "셀 편집 취소", "Cancel cell edit"),
                        cx,
                        |x: &mut Self, w, cx| {
                            x.grid.entered = None;
                            x.grid.focus.focus(w);
                            cx.notify()
                        },
                    )),
            );
        }
        let make_cell = |width: f32| {
            div()
                .w(px(width))
                .min_h(crate::ui::row_height(cx))
                .flex_shrink_0()
                .px_2()
                .flex()
                .items_center()
                .border_b_1()
                .border_color(colors.line)
        };
        let size = |k: &str| match k {
            "name" => 108.,
            "email" => 220.,
            "orgName" => 170.,
            "employeeNo" => 92.,
            _ => 124.,
        };
        let total: f32 = cols.iter().map(|(k, _, _)| size(k)).sum();
        let mut head = div().flex().bg(colors.panel);
        for (k, ko, en) in &cols {
            head = head.child(
                make_cell(size(k))
                    .text_sm()
                    .text_color(colors.muted)
                    .child(text(cx, ko, en)),
            );
        }
        let mut table = div().w(px(total)).flex().flex_col().child(head);
        for (ri, row) in self.rows.iter().enumerate() {
            let mut line = div().flex();
            for (ci, (k, _, _)) in cols.iter().enumerate() {
                let p = (ri, ci);
                let val = self.read_cell(p);
                let sel = self.grid.range.is_some_and(|r| r.contains(p));
                let mut d = make_cell(size(k))
                    .id(("emp-cell", ri * 8 + ci))
                    .relative()
                    .cursor_pointer()
                    .child(val)
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |x: &mut Self, e: &gpui::MouseDownEvent, w, cx| {
                            if x.grid.entered.is_some() || x.busy {
                                return;
                            }
                            x.grid.focus.focus(w);
                            x.grid.drag = true;
                            x.grid.range = Some(Range {
                                a: if e.modifiers.shift {
                                    x.grid.range.map_or(p, |sel| sel.a)
                                } else {
                                    p
                                },
                                b: p,
                            });
                            if e.click_count == 2 {
                                x.grid.drag = false;
                                x.start_cell(p, w, cx)
                            }
                            cx.notify()
                        }),
                    )
                    .on_mouse_move(cx.listener(
                        move |x: &mut Self, e: &gpui::MouseMoveEvent, _, cx| {
                            if !x.grid.drag || !e.dragging() {
                                return;
                            }
                            if let Some(seed) = x.grid.fill {
                                let (t, l, b, r) = seed.bounds();
                                let end = if p.0 > b { (p.0, r) } else { (b, p.1.max(r)) };
                                x.grid.range = Some(Range { a: (t, l), b: end });
                            } else if let Some(range) = &mut x.grid.range {
                                range.b = p
                            }
                            cx.notify()
                        },
                    ));
                if sel {
                    d = d.bg(colors.selected)
                }
                if self
                    .batch
                    .edits
                    .get(strv(row, "id"))
                    .and_then(|v| v["values"].get(k))
                    .is_some()
                {
                    d = d.font_weight(FontWeight::BOLD);
                }
                if self.grid.range.is_some_and(|r| {
                    let (_, _, bottom, right) = r.bounds();
                    p == (bottom, right)
                }) && self.grid.active
                    && !self.busy
                    && self.grid.fill.is_none()
                {
                    d = d.child(
                        div()
                            .id("fill-handle")
                            .absolute()
                            .bottom_0()
                            .right_0()
                            .w(px(10.))
                            .h(px(10.))
                            .bg(colors.accent)
                            .cursor_pointer()
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|x: &mut Self, _, _, cx| {
                                    cx.stop_propagation();
                                    x.grid.drag = true;
                                    x.grid.fill = x.grid.range;
                                    cx.notify()
                                }),
                            ),
                    );
                }
                line = line.child(d);
            }
            table = table.child(line);
        }
        out.child(
            div()
                .id("employee-sheet")
                .max_h(px(390.))
                .w_full()
                .overflow_scroll()
                .track_focus(&self.grid.focus)
                .on_key_down(cx.listener(Self::grid_keys))
                .on_mouse_up(
                    MouseButton::Left,
                    cx.listener(|x: &mut Self, _, _, cx| x.finish_fill(cx)),
                )
                .on_mouse_up_out(
                    MouseButton::Left,
                    cx.listener(|x: &mut Self, _, _, cx| {
                        if x.grid.drag {
                            x.finish_fill(cx)
                        }
                    }),
                )
                .child(table),
        )
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clipboard_quotes_and_rectangles() {
        assert_eq!(
            parse_clipboard("\"a\tb\"\t\"x\"\"y\"\r\n").unwrap(),
            [vec!["a\tb", "x\"y"]]
        );
        assert!(parse_clipboard("a\tb\nc").is_err());
        assert_eq!(quote("a\tb"), "\"a\tb\"");
    }
    #[test]
    fn fill_dates_and_decimals() {
        assert_eq!(
            fill_value(&["2024-02-28".into()], 1, "hireDate"),
            "2024-02-29"
        );
        assert_eq!(
            fill_value(
                &["999999999990.01".into(), "999999999990.02".into()],
                2,
                "monthlySalary"
            ),
            "999999999990.03"
        );
        assert_eq!(fill_value(&["a".into(), "b".into()], 3, "position"), "b");
    }
}
