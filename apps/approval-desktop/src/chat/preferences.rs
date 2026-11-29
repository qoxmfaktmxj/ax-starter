use super::*;
use gpui_component::menu::{DropdownMenu, PopupMenuItem};
use serde::Serialize;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum NotificationMode {
    #[default]
    All,
    Mentions,
    Off,
}
impl NotificationMode {
    pub(super) fn allows(self, mentioned: bool) -> bool {
        self == Self::All || (self == Self::Mentions && mentioned)
    }
    fn label(self, cx: &App) -> String {
        match self {
            Self::All => text(cx, "전체 알림", "All messages"),
            Self::Mentions => text(cx, "@멘션만", "@mentions only"),
            Self::Off => text(cx, "알림 끄기", "Notifications off"),
        }
    }
}

impl Chat {
    pub(super) fn notification_menu(
        &self,
        room: &RoomRow,
        cx: &Context<Self>,
    ) -> impl IntoElement + use<> {
        let id = room.id;
        let mode = room.notification_mode;
        let version = room.notification_version;
        let owner = cx.weak_entity();
        Button::new("chat-notifications")
            .label(mode.label(cx))
            .dropdown_caret(true)
            .disabled(self.saving_mode.is_some() || version == 0)
            .dropdown_menu(move |mut menu, _, cx| {
                for choice in [
                    NotificationMode::All,
                    NotificationMode::Mentions,
                    NotificationMode::Off,
                ] {
                    let owner = owner.clone();
                    menu = menu.item(
                        PopupMenuItem::new(choice.label(cx))
                            .checked(choice == mode)
                            .on_click(move |_, _, cx| {
                                if choice != mode {
                                    let _ = owner
                                        .update(cx, |s, cx| s.save_mode(id, choice, version, cx));
                                }
                            }),
                    );
                }
                menu
            })
    }
    fn save_mode(
        &mut self,
        id: Uuid,
        mode: NotificationMode,
        version: u32,
        cx: &mut Context<Self>,
    ) {
        if self.saving_mode.is_some() {
            return;
        }
        self.saving_mode = Some(id);
        let client = self.client.clone();
        native::run(
            cx,
            move || {
                client.post::<Value>(API, &json!({
            "action":"notifications", "roomId":id, "requestId":Uuid::new_v4(), "mode":mode, "version":version
        }))
            },
            move |s, result, cx| {
                s.saving_mode = None;
                match result {
                    Ok(_) => {
                        if let Some(mut row) = s
                            .rooms
                            .iter()
                            .find(|r| r.id == id && r.notification_version == version)
                            .cloned()
                        {
                            row.notification_mode = mode;
                            row.notification_version = version + 1;
                            s.summary(row, false, cx);
                        }
                    }
                    Err(e) => {
                        s.refresh_rooms(cx);
                        if s.current == Some(id) {
                            s.error = Some(e.message());
                        }
                    }
                }
            },
        );
        cx.notify();
    }
}
