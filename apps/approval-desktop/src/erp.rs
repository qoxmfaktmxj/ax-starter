use gpui::{
    AnyView, App, Context, Div, Entity, IntoElement, SharedString, Window, div, prelude::*, px,
};
use gpui_component::{
    IndexPath,
    input::InputState,
    select::{SearchableVec, SelectItem, SelectState},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::{
    api::Failure,
    native::{Client, Route},
    ui::{palette, text},
};

mod orders;
mod receipts;
mod requests;

pub fn view(route: Route, client: Client, window: &mut Window, cx: &mut App) -> AnyView {
    match route {
        Route::PurchaseRequests => cx
            .new(|cx| requests::Requests::new(client, window, cx))
            .into(),
        Route::PurchaseOrders => cx.new(|cx| orders::Orders::new(client, cx)).into(),
        Route::Receipts => cx.new(|cx| receipts::Receipts::new(client, cx)).into(),
        _ => unreachable!("non-purchasing route"),
    }
}

#[derive(Clone, Deserialize)]
struct Item {
    id: String,
    code: String,
    name: String,
    unit: String,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
struct DraftLine {
    id: String,
    item_id: Option<String>,
    quantity: Option<i32>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Draft {
    id: String,
    row_version: i32,
    lines: Vec<DraftLine>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceLine {
    source_line_id: String,
    code: String,
    name: String,
    unit: String,
    quantity: i32,
}

#[derive(Clone)]
struct Choice {
    id: String,
    title: String,
}
impl SelectItem for Choice {
    type Value = String;
    fn title(&self) -> SharedString {
        self.title.clone().into()
    }
    fn value(&self) -> &String {
        &self.id
    }
}
type Picker = Entity<SelectState<SearchableVec<Choice>>>;
fn picker(choices: &[Choice], selected: Option<&str>, window: &mut Window, cx: &mut App) -> Picker {
    let index = choices
        .iter()
        .position(|x| Some(x.id.as_str()) == selected)
        .map(IndexPath::new);
    cx.new(|cx| {
        SelectState::new(SearchableVec::new(choices.to_vec()), index, window, cx).searchable(true)
    })
}
fn input(value: &str, window: &mut Window, cx: &mut App) -> Entity<InputState> {
    cx.new(|cx| InputState::new(window, cx).default_value(value.to_owned()))
}
fn quantity(raw: &str) -> Result<Option<i32>, ()> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    if !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(());
    }
    raw.parse::<i32>()
        .ok()
        .filter(|n| *n > 0)
        .map(Some)
        .ok_or(())
}

#[derive(Clone)]
struct Command {
    path: String,
    body: Value,
}
impl Command {
    fn new(path: String, mut body: Value) -> Self {
        body["requestId"] = Uuid::new_v4().to_string().into();
        Self { path, body }
    }
    fn send<T: serde::de::DeserializeOwned>(&self, client: &Client) -> Result<T, Failure> {
        client.post(&self.path, &self.body)
    }
}
fn uncertain(error: &Failure) -> bool {
    error.status().is_none_or(|s| s >= 500 || s == 408)
}

fn error_text(error: &Failure, cx: &App) -> String {
    let message = error.message();
    let translation = match message.as_str() {
        "이미 상신한 구매요청입니다." => {
            "The purchase request has already been submitted."
        }
        "중복된 품목 행입니다." => "An item row is duplicated.",
        "중복 없이 각 행의 품목을 선택하세요." => {
            "Select a different item for each line."
        }
        "활성 품목과 양의 정수 수량을 입력하세요." => {
            "Select an active item and enter a positive whole quantity."
        }
        "발주 담당 조직이 필요합니다." => "A purchasing organization is required.",
        "활성 공급사를 선택하세요." => "Choose an active supplier.",
        "같은 요청 행을 두 번 배정할 수 없습니다." => {
            "The same request line cannot be allocated twice."
        }
        "원요청의 품목 행을 확인하세요." => "Check the item in the original request.",
        "발주 가능 수량이 변경되었습니다. 최신 잔량을 확인하세요." => {
            "Available quantity changed. Check the latest balance."
        }
        "발주를 먼저 확정하세요." => "Confirm the purchase order first.",
        "미입고 수량이 변경되었습니다. 잔량을 확인하세요." => {
            "Outstanding quantity changed. Check the latest balance."
        }
        _ => match error.status() {
            Some(401) => "Your session expired.",
            Some(403) => "You do not have permission for this task.",
            Some(404) => "Record not found.",
            Some(409) => "The record changed. Check the latest version.",
            Some(422) => "Check your input.",
            _ => "Could not confirm the result. Try again.",
        },
    };
    text(cx, &message, translation)
}

fn stack() -> Div {
    div().flex().flex_col().gap_3().w_full().min_w_0()
}
fn actions() -> Div {
    div().flex().flex_wrap().items_center().gap_2()
}
fn block(cx: &App) -> Div {
    stack().py_3().border_b_1().border_color(palette(cx).line)
}
fn heading(ko: &str, en: &str, cx: &App) -> Div {
    div()
        .text_lg()
        .font_weight(gpui::FontWeight::SEMIBOLD)
        .child(text(cx, ko, en))
}
fn caption(s: impl Into<SharedString>, cx: &App) -> Div {
    div()
        .text_sm()
        .text_color(palette(cx).muted)
        .child(s.into())
}
fn field(label: String, element: impl IntoElement, cx: &App) -> Div {
    div()
        .flex()
        .flex_col()
        .gap_1()
        .flex_1()
        .min_w(px(120.))
        .child(caption(label, cx))
        .child(element)
}
fn panel(content: Div) -> impl IntoElement {
    div()
        .id("erp-scroll")
        .size_full()
        .overflow_y_scroll()
        .child(content.pb_5())
}

fn validate_unique(lines: &[DraftLine], review: bool) -> Result<(), ()> {
    let mut used = std::collections::HashSet::new();
    if lines.len() > 100 || (review && lines.is_empty()) {
        return Err(());
    }
    for row in lines {
        if review && (row.item_id.is_none() || row.quantity.is_none()) {
            return Err(());
        }
        if let Some(id) = row.item_id.as_deref() {
            if !used.insert(id) {
                return Err(());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn quantities_preserve_blank_and_reject_partial_or_overflowing_numbers() {
        assert_eq!(quantity("  "), Ok(None));
        assert_eq!(quantity("4"), Ok(Some(4)));
        for bad in ["0", "-1", "1.5", "4개", "2147483648"] {
            assert_eq!(quantity(bad), Err(()))
        }
    }
    #[test]
    fn drafts_allow_empty_items_but_reviews_require_distinct_complete_lines() {
        let mut row = DraftLine {
            id: "line-A".into(),
            item_id: None,
            quantity: None,
        };
        assert!(validate_unique(&[row.clone()], false).is_ok());
        assert!(validate_unique(&[row.clone()], true).is_err());
        row.item_id = Some("item".into());
        row.quantity = Some(1);
        assert!(validate_unique(&[row.clone()], true).is_ok());
        assert!(validate_unique(&[row.clone(), row], false).is_err());
    }
    #[test]
    fn retry_replays_the_exact_command_and_independent_commands_have_different_ids() {
        let cmd = Command::new("/some".into(), serde_json::json!({"quantity":1}));
        assert_eq!(cmd.clone().body, cmd.body);
        let next = Command::new("/some".into(), serde_json::json!({"quantity":1}));
        assert_ne!(next.body["requestId"], cmd.body["requestId"]);
    }
}
#[cfg(test)]
mod live;
