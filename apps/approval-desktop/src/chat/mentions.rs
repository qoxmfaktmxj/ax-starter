use super::{Chat, InputState};
use gpui::{Context, Task, WeakEntity, Window};
use gpui_component::input::{CompletionProvider, Rope, RopeExt};
use lsp_types::{
    CompletionContext, CompletionItem, CompletionResponse, CompletionTextEdit, Range, TextEdit,
};
use std::cell::Cell;
use uuid::Uuid;

pub(super) struct Participants {
    pub chat: WeakEntity<Chat>,
    pub room: Uuid,
    pub searching: Cell<bool>,
}

fn query(text: &str, cursor: usize) -> Option<(usize, &str)> {
    let before = text.get(..cursor)?;
    let at = before.rfind('@')?;
    if before[..at]
        .chars()
        .next_back()
        .is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '@')
    {
        return None;
    }
    let term = &before[at + 1..];
    (term.len() <= 320
        && term
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | ' ' | '\'' | '_')))
    .then_some((at, term))
}

impl CompletionProvider for Participants {
    fn is_completion_trigger(&self, _: usize, inserted: &str, _: &mut Context<InputState>) -> bool {
        inserted.contains('@') || self.searching.get()
    }
    fn completions(
        &self,
        rope: &Rope,
        offset: usize,
        _: CompletionContext,
        _: &mut Window,
        cx: &mut Context<InputState>,
    ) -> Task<anyhow::Result<CompletionResponse>> {
        let body = rope.to_string();
        let token = query(&body, offset);
        self.searching.set(token.is_some());
        let items = token
            .and_then(|(start, term)| {
                let term = term.to_lowercase();
                let range = Range::new(
                    rope.offset_to_position(start),
                    rope.offset_to_position(offset),
                );
                self.chat
                    .read_with(cx, |chat, _| {
                        chat.room
                            .iter()
                            .filter(|r| r.id == self.room)
                            .flat_map(|r| &r.people)
                            .filter(|p| p.mentionable && Some(p.id) != chat.me)
                            .filter(|p| {
                                p.name.to_lowercase().contains(&term)
                                    || p.number.to_lowercase().contains(&term)
                            })
                            .map(|p| CompletionItem {
                                label: p.name.clone(),
                                detail: Some(p.number.clone()),
                                filter_text: Some(String::new()),
                                text_edit: Some(CompletionTextEdit::Edit(TextEdit {
                                    range,
                                    new_text: format!("@{}[{}] ", p.name, p.number),
                                })),
                                ..Default::default()
                            })
                            .collect()
                    })
                    .ok()
            })
            .unwrap_or_default();
        Task::ready(Ok(CompletionResponse::Array(items)))
    }
}

#[cfg(test)]
mod tests {
    use super::query;
    #[test]
    fn mention_at_the_cursor_allows_korean_and_employee_numbers_but_skips_email() {
        let text = "📌 담당 @김가 뒤 문장";
        assert_eq!(
            query(text, text.find(" 뒤").unwrap()),
            Some(("📌 담당 ".len(), "김가"))
        );
        assert_eq!(query("@E00", 4), Some((0, "E00")));
        assert_eq!(query("@", 1), Some((0, "")));
        assert_eq!(query("a@corp", 6), None);
        assert_eq!(query("@Kim[E002] ", 11), None);
    }
}
