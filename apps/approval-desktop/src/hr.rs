use crate::native::{Client, Route};
use crate::ui::{button, palette, text};
use gpui::{
    AnyView, App, Context, Div, ElementId, Entity, FontWeight, PathPromptOptions, SharedString,
    Stateful, Window, div, prelude::*, px,
};
use gpui_component::input::{Input, InputState};
use serde_json::{Value, json};
use uuid::Uuid;

#[path = "hr/employees.rs"]
mod employees;
#[path = "hr/organization.rs"]
mod organization;
#[path = "hr/training.rs"]
mod training;

pub fn view(route: Route, client: Client, window: &mut Window, cx: &mut App) -> AnyView {
    match route {
        Route::Employees => cx
            .new(|cx| employees::Employees::new(client, window, cx))
            .into(),
        Route::Profile | Route::Organization => cx
            .new(|cx| organization::Directory::new(route, client, cx))
            .into(),
        Route::Training => cx
            .new(|cx| training::Training::new(client, window, cx))
            .into(),
        _ => unreachable!(),
    }
}

fn input(value: &str, multi: bool, window: &mut Window, cx: &mut App) -> Entity<InputState> {
    cx.new(|cx| {
        let state = InputState::new(window, cx);
        let state = if multi {
            state.multi_line(true).rows(4)
        } else {
            state
        };
        state.default_value(value.to_owned())
    })
}
fn field(label: String, state: &Entity<InputState>, disabled: bool, cx: &App) -> Div {
    div()
        .min_w_0()
        .flex_1()
        .flex()
        .flex_col()
        .gap_1()
        .child(div().text_sm().text_color(palette(cx).muted).child(label))
        .child(Input::new(state).disabled(disabled))
}
fn panel(title: String, cx: &App) -> Div {
    div().flex().flex_col().gap_3().child(
        div()
            .text_lg()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(palette(cx).text)
            .child(title),
    )
}
fn tools() -> Div {
    div().flex().flex_wrap().items_center().gap_2()
}
fn btn<V: 'static>(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    cx: &Context<V>,
    f: impl Fn(&mut V, &mut Window, &mut Context<V>) + 'static,
) -> Stateful<Div> {
    button(
        id,
        label,
        cx.listener(move |this, _, window, cx| f(this, window, cx)),
    )
}
fn note(s: &str, cx: &App) -> Div {
    div()
        .text_color(palette(cx).muted)
        .text_sm()
        .child(s.to_owned())
}
fn line(k: String, v: impl Into<SharedString>, cx: &App) -> Div {
    div()
        .flex()
        .gap_3()
        .py_1()
        .child(div().w(px(124.)).text_color(palette(cx).muted).child(k))
        .child(div().flex_1().min_w_0().child(v.into()))
}
fn strv<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}
fn list<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v.get(k)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
}
fn key(s: &str) -> SharedString {
    s.to_owned().into()
}

// 같은 요청을 재시도할 때는 같은 본문과 요청 ID를 사용한다.
#[derive(Default)]
struct Command(Option<(Value, String)>);
impl Command {
    fn body(&mut self, mut v: Value) -> Value {
        let id = match &self.0 {
            Some((previous, id)) if previous == &v => id.clone(),
            _ => {
                let id = Uuid::new_v4().to_string();
                self.0 = Some((v.clone(), id.clone()));
                id
            }
        };
        v["requestId"] = json!(id);
        v
    }
    fn clear(&mut self) {
        self.0 = None;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn same_command_has_same_id_until_success() {
        let mut c = Command::default();
        let a = c.body(json!({"v":1}));
        assert_eq!(a, c.body(json!({"v":1})));
        assert_ne!(a["requestId"], c.body(json!({"v":2}))["requestId"]);
        c.clear();
        assert_ne!(a["requestId"], c.body(json!({"v":1}))["requestId"]);
    }
}
