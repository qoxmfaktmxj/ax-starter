use crate::native::{self, Client, Route};
use crate::ui::{date_time, palette, text};
use gpui::{prelude::*, *};
use gpui_component::{
    Disableable, Selectable,
    button::{Button, ButtonVariants},
    input::{Input, InputState},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use uuid::Uuid;

mod live;
mod mentions;
mod preferences;
use preferences::NotificationMode;
mod policy;
mod toast;

gpui::actions!(chat_room, [SendMessage]);
pub fn init(cx: &mut App) {
    toast::identify_process();
    cx.bind_keys([KeyBinding::new("ctrl-enter", SendMessage, Some("ChatRoom"))]);
}
const API: &str = "/api/chat";
#[derive(Clone, Deserialize)]
struct Person {
    id: Uuid,
    name: String,
    #[serde(rename = "employeeNo")]
    number: String,
    #[serde(default)]
    organization: String,
    #[serde(default)]
    mentionable: bool,
}
#[derive(Deserialize)]
struct People {
    people: Vec<Person>,
    #[serde(rename = "hasMore")]
    more: bool,
}
#[derive(Clone, Deserialize)]
struct RoomRow {
    id: Uuid,
    title: String,
    unread: u32,
    #[serde(default, rename = "notificationMode")]
    notification_mode: NotificationMode,
    #[serde(default, rename = "notificationVersion")]
    notification_version: u32,
}
#[derive(Deserialize)]
struct Rooms {
    rooms: Vec<RoomRow>,
    #[serde(rename = "employeeId")]
    me: Uuid,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Message {
    seq: i32,
    sender_id: Uuid,
    sender: String,
    body: String,
    #[serde(default)]
    mentioned: bool,
    sent_at: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Conversation {
    id: Uuid,
    title: String,
    people: Vec<Person>,
    messages: Vec<Message>,
    has_older: bool,
}
#[derive(Clone, Copy, Eq, PartialEq)]
enum Page {
    List,
    Room,
    Create,
    Invite,
}
pub struct UnreadChanged;
fn action<T: 'static>(
    id: impl Into<ElementId>,
    label: String,
    disabled: bool,
    cx: &Context<T>,
    f: impl Fn(&mut T, &mut Window, &mut Context<T>) + 'static,
) -> Button {
    Button::new(id)
        .label(label)
        .disabled(disabled)
        .on_click(cx.listener(move |this, _, win, cx| f(this, win, cx)))
}
fn bar() -> Div {
    div().flex_none().flex().flex_wrap().items_center().gap_2()
}
fn entry(win: &mut Window, cx: &mut App, multiline: bool) -> Entity<InputState> {
    cx.new(|cx| {
        let state = InputState::new(win, cx);
        if multiline {
            state.multi_line(true).rows(2)
        } else {
            state
        }
    })
}
pub fn policy_view(client: Client, cx: &mut App) -> AnyView {
    cx.new(|cx| policy::Policy::new(client, cx)).into()
}
pub struct Chat {
    saving_mode: Option<Uuid>,
    shown: bool,
    window_active: bool,
    hwnd: Option<isize>,
    notifications: Option<toast::Notifications>,
    notification_error: bool,
    seen: HashMap<Uuid, i32>,
    snapshot_edits: Option<HashMap<Uuid, RoomRow>>,
    snapshot_again: bool,
    target: Option<Uuid>,
    client: Client,
    page: Page,
    rooms: Vec<RoomRow>,
    me: Option<Uuid>,
    current: Option<Uuid>,
    room: Option<Conversation>,
    drafts: HashMap<Uuid, Entity<InputState>>,
    name: Entity<InputState>,
    query: Entity<InputState>,
    selected: BTreeMap<Uuid, Person>,
    found: Option<People>,
    share_all: bool,
    show_people: bool,
    cursors: Vec<i32>,
    scroll: ScrollHandle,
    read_through: i32,
    refreshing: bool,
    sync_again: bool,
    arriving: Vec<Message>,
    socket: Option<Task<()>>,
    reconnecting: bool,
    revision: u64,
    searching: bool,
    writing: bool,
    pending: Option<Value>,
    error: Option<String>,
}
impl EventEmitter<UnreadChanged> for Chat {}
impl Chat {
    pub fn new(client: Client, win: &mut Window, cx: &mut Context<Self>) -> Self {
        let hwnd = toast::hwnd(win);
        let notifications = toast::Notifications::start().ok().map(|(n, receiver)| {
            cx.spawn_in(win, async move |weak, cx| {
                while let Ok(id) = receiver.recv().await {
                    if weak
                        .update(cx, |s: &mut Self, cx| {
                            s.shown = false;
                            native::go(Route::Chat, Some(id.to_string()), cx);
                        })
                        .is_err()
                    {
                        break;
                    }
                    let _ = cx.update(|window, _| window.activate_window());
                }
            })
            .detach();
            n
        });
        let mut chat = Self {
            hwnd,
            saving_mode: None,
            shown: false,
            window_active: win.is_window_active(),
            notification_error: notifications.is_none(),
            notifications,
            seen: HashMap::new(),
            snapshot_edits: None,
            snapshot_again: false,
            target: None,
            client,
            page: Page::List,
            rooms: vec![],
            me: None,
            current: None,
            room: None,
            drafts: HashMap::new(),
            name: entry(win, cx, false),
            query: entry(win, cx, false),
            selected: BTreeMap::new(),
            found: None,
            share_all: false,
            show_people: false,
            cursors: vec![],
            scroll: ScrollHandle::new(),
            read_through: 0,
            refreshing: false,
            sync_again: false,
            arriving: Vec::new(),
            socket: None,
            reconnecting: false,
            revision: 0,
            searching: false,
            writing: false,
            pending: None,
            error: None,
        };
        native::register_draft(cx, |s: &Self, cx| {
            let mut raw: Vec<_> = s
                .drafts
                .values()
                .map(|f| f.read(cx).value().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            if s.page == Page::Create && !s.name.read(cx).value().is_empty() {
                raw.push(s.name.read(cx).value().to_string());
            }
            raw.join("\n")
        });
        cx.observe_window_activation(win, |s, win, cx| {
            s.window_active = win.is_window_active();
            s.acknowledge_latest(cx);
        })
        .detach();
        chat.connect_live(cx);
        chat.refresh_rooms(cx);
        chat
    }
    pub fn focus_room(&mut self, id: Uuid) {
        self.target = Some(id);
    }
    pub fn set_shown(&mut self, shown: bool, cx: &mut Context<Self>) {
        self.shown = shown;
        if shown {
            self.acknowledge_latest(cx);
        }
    }
    fn reading(&self, id: Uuid) -> bool {
        self.shown
            && self.page == Page::Room
            && self.current == Some(id)
            && self.cursors.is_empty()
            && self.target.is_none_or(|target| target == id)
            && self.window_active
            && !toast::minimized(self.hwnd)
    }
    fn acknowledge_latest(&mut self, cx: &mut Context<Self>) {
        if let Some(room) = &self.room
            && let Some(msg) = room.messages.last()
        {
            self.acknowledge(room.id, msg.seq, cx);
        }
    }
    pub fn unread(&self) -> u64 {
        self.rooms.iter().map(|r| u64::from(r.unread)).sum()
    }
    fn refresh_rooms(&mut self, cx: &mut Context<Self>) {
        if self.snapshot_edits.is_some() {
            self.snapshot_again = true;
            return;
        }
        self.snapshot_edits = Some(HashMap::new());
        let client = self.client.clone();
        native::run(
            cx,
            move || client.get::<Rooms>(&format!("{API}?view=rooms")),
            |s, result, cx| {
                let edits = s.snapshot_edits.take().unwrap_or_default();
                match result {
                    Ok(list) => {
                        s.me = Some(list.me);
                        let old = s.unread();
                        s.rooms = list.rooms;
                        for (_, row) in edits {
                            s.merge_row(row, false);
                        }
                        if let Some(n) = &mut s.notifications {
                            n.reconcile(&s.rooms);
                        }
                        if old != s.unread() {
                            cx.emit(UnreadChanged);
                        }
                        if s.page == Page::List {
                            s.error = None;
                        }
                    }
                    Err(e) => s.error = Some(e.message()),
                }
                if std::mem::take(&mut s.snapshot_again) {
                    s.refresh_rooms(cx);
                }
            },
        );
    }
    fn merge_row(&mut self, row: RoomRow, move_to_front: bool) {
        if let Some(i) = self.rooms.iter().position(|r| r.id == row.id) {
            if !move_to_front {
                self.rooms[i] = row;
                return;
            }
            self.rooms.remove(i);
        }
        self.rooms.insert(0, row);
    }
    fn summary(&mut self, mut row: RoomRow, move_to_front: bool, cx: &mut Context<Self>) {
        if let Some(newer) = self
            .rooms
            .iter()
            .find(|r| r.id == row.id && r.notification_version > row.notification_version)
        {
            row.notification_mode = newer.notification_mode;
            row.notification_version = newer.notification_version;
        }
        if (row.unread == 0
            || self
                .rooms
                .iter()
                .any(|r| r.id == row.id && r.notification_mode != row.notification_mode))
            && let Some(n) = &mut self.notifications
        {
            n.clear(row.id);
        }
        if let Some(edits) = &mut self.snapshot_edits {
            edits.insert(row.id, row.clone());
        }
        let old = self.unread();
        self.merge_row(row, move_to_front);
        if old != self.unread() {
            cx.emit(UnreadChanged);
        }
    }
    fn locked(&self) -> bool {
        self.writing || self.pending.is_some()
    }
    fn change_page(&mut self, page: Page) {
        self.revision += 1;
        self.arriving.clear();
        self.sync_again = false;
        self.page = page;
        self.refreshing = false;
        self.searching = false;
        self.error = None;
    }
    fn list(&mut self, cx: &mut Context<Self>) {
        self.change_page(Page::List);
        self.current = None;
        self.room = None;
        self.refresh(cx);
        cx.notify();
    }
    fn open(&mut self, id: Uuid, cx: &mut Context<Self>) {
        self.change_page(Page::Room);
        self.current = Some(id);
        self.room = None;
        self.cursors.clear();
        self.show_people = false;
        self.read_through = 0;

        self.scroll = ScrollHandle::new();
        self.refresh(cx);
        cx.notify();
    }
    fn refresh(&mut self, cx: &mut Context<Self>) {
        if self.refreshing || !matches!(self.page, Page::List | Page::Room) {
            return;
        }
        let Some(id) = self.current else {
            self.refresh_rooms(cx);
            return;
        };
        let client = self.client.clone();
        let revision = self.revision;
        let before = self.cursors.last().copied();
        self.refreshing = true;
        native::run(
            cx,
            move || {
                let mut url = format!("{API}?view=room&roomId={id}");
                if let Some(seq) = before {
                    url.push_str(&format!("&before={seq}"));
                }
                client.get::<Conversation>(&url)
            },
            move |s, r, cx| {
                if s.revision != revision {
                    return;
                }
                s.refreshing = false;
                let loaded = r.is_ok();
                match r {
                    Ok(room) => {
                        let last = room.messages.last().map_or(0, |m| m.seq);
                        let follow = s.room.is_none()
                            || s.scroll.max_offset().height + s.scroll.offset().y < px(36.);
                        let changed = s
                            .room
                            .as_ref()
                            .and_then(|d| d.messages.last())
                            .map_or(0, |m| m.seq)
                            != last;
                        let id = room.id;
                        s.room = Some(room);
                        if s.pending.is_none() {
                            s.error = None;
                        }
                        if before.is_none() && changed && follow {
                            s.scroll.scroll_to_bottom();
                        }
                        if before.is_none() {
                            s.acknowledge(id, last, cx);
                        }
                    }
                    Err(e) => {
                        if matches!(e.status(), Some(403 | 404)) {
                            s.room = None;
                            s.refresh_rooms(cx);
                        }
                        s.error = Some(e.message());
                    }
                }
                if std::mem::take(&mut s.sync_again) {
                    s.arriving.clear();
                    s.refresh(cx);
                } else {
                    let arrivals = std::mem::take(&mut s.arriving);
                    if loaded && before.is_none() {
                        for msg in arrivals {
                            s.receive_message(msg, cx);
                        }
                    }
                }
            },
        );
    }
    fn picker(&mut self, page: Page, win: &mut Window, cx: &mut Context<Self>) {
        self.change_page(page);
        self.selected.clear();
        self.found = None;
        self.share_all = false;
        self.query = entry(win, cx, false);
        if page == Page::Create {
            self.name = entry(win, cx, false);
        }
        cx.notify();
    }
    fn search(&mut self, cx: &mut Context<Self>) {
        let query = self.query.read(cx).value().trim().to_owned();
        if query.is_empty() || self.searching {
            return;
        }
        self.searching = true;
        self.found = None;
        self.error = None;
        let rev = self.revision;
        let client = self.client.clone();
        let encoded =
            percent_encoding::utf8_percent_encode(&query, percent_encoding::NON_ALPHANUMERIC)
                .to_string();
        native::run(
            cx,
            move || client.get::<People>(&format!("{API}?view=people&q={encoded}")),
            move |s, r, _| {
                if rev != s.revision {
                    return;
                }
                s.searching = false;
                match r {
                    Ok(people) => s.found = Some(people),
                    Err(e) => s.error = Some(e.message()),
                }
            },
        );
        cx.notify();
    }
    fn submit(&mut self, cx: &mut Context<Self>) {
        if self.writing {
            return;
        }
        if self.pending.is_none() {
            let ids: Vec<_> = self.selected.keys().collect();
            let data = match self.page {
                Page::Room => {
                    let Some(id) = self.current else { return };
                    let body = self.drafts[&id].read(cx).value().to_string();
                    if body.trim().is_empty() {
                        self.error = Some(text(cx, "메시지를 입력하세요.", "Enter a message."));
                        cx.notify();
                        return;
                    }
                    json!({"action":"send","roomId":id,"body":body})
                }
                Page::Create | Page::Invite => {
                    if ids.is_empty() {
                        self.error = Some(text(
                            cx,
                            "초대할 직원을 선택하세요.",
                            "Select employees to invite.",
                        ));
                        cx.notify();
                        return;
                    }
                    if self.page == Page::Create {
                        let title = self.name.read(cx).value().trim().to_owned();
                        if title.is_empty() {
                            self.error = Some(text(
                                cx,
                                "대화방 이름을 입력하세요.",
                                "Enter a conversation name.",
                            ));
                            cx.notify();
                            return;
                        }
                        json!({"action":"create","title":title,"employeeIds":ids})
                    } else {
                        json!({"action":"invite","roomId":self.current,"employeeIds":ids,"history":if self.share_all{"all"}else{"sinceInvite"}})
                    }
                }
                _ => return,
            };
            let mut data = data;
            data["requestId"] = json!(Uuid::new_v4());
            self.pending = Some(data);
        }
        let data = self.pending.clone().unwrap();
        let client = self.client.clone();
        self.writing = true;
        self.error = None;
        native::run(
            cx,
            move || client.post::<Value>(API, &data),
            |s, r, cx| {
                s.writing = false;
                match r {
                    Ok(reply) => {
                        s.pending = None;
                        if s.page == Page::Room {
                            if let Some(id) = s.current {
                                s.drafts.remove(&id);
                            }
                            let viewing_history = !s.cursors.is_empty();
                            s.cursors.clear();
                            s.scroll.scroll_to_bottom();
                            if viewing_history || s.reconnecting {
                                s.change_page(Page::Room);
                                s.refresh(cx);
                            }
                        } else if let Some(id) = reply["roomId"]
                            .as_str()
                            .and_then(|v| Uuid::parse_str(v).ok())
                        {
                            s.change_page(Page::Room);
                            s.current = Some(id);
                            s.room = None;
                            s.show_people = false;
                            s.cursors.clear();
                            s.read_through = 0;
                            s.refresh(cx);
                        }
                    }
                    Err(e) => {
                        if e.status().is_some_and(|n| n < 500) {
                            s.pending = None;
                        }
                        s.error = Some(e.message());
                    }
                }
            },
        );
        cx.notify();
    }
    fn list_view(&self, cx: &Context<Self>) -> Div {
        let mut rows = div()
            .id("chat-rooms")
            .flex_1()
            .min_h_0()
            .overflow_y_scroll();
        for room in &self.rooms {
            let id = room.id;
            let label = if room.unread > 0 {
                format!(
                    "{}    {}",
                    room.title,
                    text(
                        cx,
                        &format!("안 읽음 {}", room.unread),
                        &format!("{} unread", room.unread)
                    )
                )
            } else {
                room.title.clone()
            };
            rows = rows.child(
                action(
                    SharedString::from(id.to_string()),
                    label,
                    false,
                    cx,
                    move |s, _, cx| s.open(id, cx),
                )
                .w_full()
                .justify_start()
                .ghost(),
            );
        }
        if self.rooms.is_empty() && self.snapshot_edits.is_some() {
            rows = rows.child(text(
                cx,
                "대화방을 불러오는 중입니다.",
                "Loading conversations…",
            ));
        } else if self.rooms.is_empty() && self.error.is_none() {
            rows = rows.child(text(
                cx,
                "참여 중인 대화방이 없습니다.",
                "No conversations yet.",
            ));
        }
        div()
            .size_full()
            .flex()
            .flex_col()
            .gap_3()
            .child(bar().child(action(
                "create-chat",
                text(cx, "새 대화방", "New conversation"),
                false,
                cx,
                |s, w, cx| s.picker(Page::Create, w, cx),
            )))
            .child(rows)
    }
    fn picker_view(&self, cx: &Context<Self>) -> Div {
        let creating = self.page == Page::Create;
        let locked = self.locked();
        let mut fields = div()
            .id("chat-picker")
            .min_h_0()
            .flex_1()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_2();
        if creating {
            fields = fields
                .child(text(cx, "대화방 이름", "Conversation name"))
                .child(Input::new(&self.name).disabled(locked));
        }
        fields = fields
            .child(text(
                cx,
                "이름, 사번 또는 이메일",
                "Name, employee ID or email",
            ))
            .child(
                bar()
                    .child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .child(Input::new(&self.query).disabled(locked)),
                    )
                    .child(action(
                        "search-people",
                        text(cx, "검색", "Search"),
                        locked || self.searching,
                        cx,
                        |s, _, cx| s.search(cx),
                    )),
            );
        if let Some(results) = &self.found {
            if results.people.is_empty() {
                fields = fields.child(text(cx, "검색 결과가 없습니다.", "No matching employees."));
            }
            for person in &results.people {
                let id = person.id;
                let existing = !creating
                    && self
                        .room
                        .as_ref()
                        .is_some_and(|r| r.people.iter().any(|p| p.id == id));
                let chosen = self.selected.contains_key(&id);
                let caption = format!(
                    "{}    {}    {}{}",
                    person.name,
                    person.number,
                    person.organization,
                    if existing {
                        text(cx, "  참여 중", "  Member")
                    } else if chosen {
                        text(cx, "  선택됨", "  Selected")
                    } else {
                        String::new()
                    }
                );
                let person = person.clone();
                fields = fields.child(
                    action(
                        SharedString::from(id.to_string()),
                        caption,
                        locked || existing,
                        cx,
                        move |s, _, cx| {
                            if s.selected.remove(&id).is_none() {
                                s.selected.insert(id, person.clone());
                            }
                            cx.notify();
                        },
                    )
                    .ghost()
                    .justify_start(),
                );
            }
            if results.more {
                fields = fields.child(text(
                    cx,
                    "검색어를 더 입력해 범위를 좁히세요.",
                    "Narrow the search to see more employees.",
                ));
            }
        }
        if !self.selected.is_empty() {
            let mut chosen = bar();
            for (&id, p) in &self.selected {
                chosen = chosen.child(action(
                    SharedString::from(format!("remove-{id}")),
                    format!("{}  ×", p.name),
                    locked,
                    cx,
                    move |s, _, cx| {
                        s.selected.remove(&id);
                        cx.notify();
                    },
                ));
            }
            fields = fields
                .child(text(cx, "초대할 직원", "Selected employees"))
                .child(chosen);
        }
        let mut footer = div()
            .flex_none()
            .flex()
            .flex_col()
            .gap_2()
            .border_t_1()
            .border_color(palette(cx).line)
            .pt_2();
        if !creating {
            footer = footer.child(text(
                cx,
                "새 참여자가 볼 수 있는 대화",
                "History for these invitees",
            ));
            let mut options = bar();
            for (all, ko, en) in [
                (false, "초대 이후만", "After invitation only"),
                (true, "이전 대화도 공유", "Include retained history"),
            ] {
                options = options.child(
                    action(
                        if all { "history-all" } else { "history-new" },
                        text(cx, ko, en),
                        locked,
                        cx,
                        move |s, _, cx| {
                            s.share_all = all;
                            cx.notify();
                        },
                    )
                    .selected(self.share_all == all),
                );
            }
            footer = footer.child(options);
        }
        let label = if self.pending.is_some() {
            text(cx, "같은 요청 재시도", "Retry request")
        } else if creating {
            text(cx, "대화방 만들기", "Create conversation")
        } else {
            text(cx, "초대하기", "Invite")
        };
        div()
            .size_full()
            .flex()
            .flex_col()
            .gap_2()
            .child(fields)
            .child(
                footer.child(
                    bar()
                        .child(
                            action("submit-invite", label, self.writing, cx, |s, _, cx| {
                                s.submit(cx)
                            })
                            .primary(),
                        )
                        .child(action(
                            "cancel-picker",
                            text(cx, "취소", "Cancel"),
                            locked,
                            cx,
                            |s, _, cx| {
                                if s.page == Page::Create {
                                    s.list(cx)
                                } else {
                                    s.change_page(Page::Room);
                                    s.refresh(cx);
                                    cx.notify();
                                }
                            },
                        ))
                        .when(!self.selected.is_empty(), |row| {
                            row.child(text(
                                cx,
                                &format!("{}명 선택", self.selected.len()),
                                &format!("{} selected", self.selected.len()),
                            ))
                        }),
                ),
            )
    }
    fn room_view(&mut self, win: &mut Window, cx: &mut Context<Self>) -> Div {
        let id = self.current.unwrap();
        let locked = self.locked();
        let owner = cx.weak_entity();
        let input = self
            .drafts
            .entry(id)
            .or_insert_with(|| {
                let input = entry(win, cx, true);
                input.update(cx, |state, _| {
                    state.lsp.completion_provider =
                        Some(std::rc::Rc::new(mentions::Participants {
                            room: id,
                            chat: owner,
                            searching: std::cell::Cell::new(false),
                        }));
                });
                input
            })
            .clone();
        let mut base = div()
            .size_full()
            .flex()
            .flex_col()
            .gap_2()
            .key_context("ChatRoom")
            .on_action(cx.listener(|s, _: &SendMessage, _, cx| {
                if s.room.is_some() {
                    s.submit(cx);
                }
            }));
        let mut top = bar().child(action(
            "chat-list",
            text(cx, "대화방 목록", "Conversations"),
            locked,
            cx,
            |s, _, cx| s.list(cx),
        ));
        let Some(room) = &self.room else {
            return base.child(top).child(action(
                "room-reload",
                text(cx, "다시 조회", "Reload"),
                self.refreshing,
                cx,
                |s, _, cx| s.refresh(cx),
            ));
        };
        top = top
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .child(room.title.clone()),
            )
            .child(action(
                "participants",
                text(
                    cx,
                    &format!("참여자 {}", room.people.len()),
                    &format!("{} members", room.people.len()),
                ),
                false,
                cx,
                |s, _, cx| {
                    s.show_people = !s.show_people;
                    cx.notify();
                },
            ))
            .child(action(
                "invite-people",
                text(cx, "직원 초대", "Invite employees"),
                locked,
                cx,
                |s, w, cx| s.picker(Page::Invite, w, cx),
            ));
        if let Some(row) = self.rooms.iter().find(|r| r.id == id) {
            top = top.child(self.notification_menu(row, cx));
        }
        base = base.child(top);
        if self.show_people {
            base = base.child(
                div()
                    .id("chat-members")
                    .max_h(rems(5.))
                    .overflow_y_scroll()
                    .text_sm()
                    .child(
                        room.people
                            .iter()
                            .map(|p| format!("{} ({})", p.name, p.number))
                            .collect::<Vec<_>>()
                            .join(", "),
                    ),
            );
        }
        let mut timeline = div()
            .id("chat-timeline")
            .track_scroll(&self.scroll)
            .flex_1()
            .min_h_0()
            .overflow_y_scroll();
        if room.has_older || !self.cursors.is_empty() {
            let before = room.messages.first().map(|m| m.seq);
            let mut pages = bar();
            if room.has_older
                && let Some(seq) = before
            {
                pages = pages.child(action(
                    "chat-older",
                    text(cx, "이전 메시지", "Older messages"),
                    locked,
                    cx,
                    move |s, _, cx| {
                        s.cursors.push(seq);
                        s.revision += 1;
                        s.refreshing = false;
                        s.refresh(cx);
                        cx.notify();
                    },
                ));
            }
            if !self.cursors.is_empty() {
                pages = pages.child(action(
                    "chat-newer",
                    text(cx, "다음 메시지", "Newer messages"),
                    locked,
                    cx,
                    |s, _, cx| {
                        s.cursors.pop();
                        s.revision += 1;
                        s.refreshing = false;
                        s.refresh(cx);
                        cx.notify();
                    },
                ));
            }
            base = base.child(pages);
        }
        if room.messages.is_empty() {
            timeline = timeline.child(text(
                cx,
                "표시할 메시지가 없습니다.",
                "No messages to display.",
            ));
        }
        for m in &room.messages {
            let who = if Some(m.sender_id) == self.me {
                text(cx, "나", "You")
            } else {
                m.sender.clone()
            };
            timeline = timeline.child(
                div()
                    .py_2()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .child(format!("{}    {}", who, date_time(cx, &m.sent_at))),
                    )
                    .child(m.body.clone()),
            );
        }
        base.child(timeline)
            .child(
                div()
                    .flex_none()
                    .border_t_1()
                    .border_color(palette(cx).line)
                    .pt_2()
                    .child(div().text_sm().child(text(
                        cx,
                        "메시지 (@로 참여자 찾기)",
                        "Message (@ to mention)",
                    )))
                    .child(Input::new(&input).h(rems(3.)).disabled(locked)),
            )
            .child(
                bar().child(
                    action(
                        "send-chat",
                        if self.pending.is_some() {
                            text(cx, "같은 메시지 재시도", "Retry message")
                        } else {
                            text(cx, "보내기", "Send")
                        },
                        self.writing,
                        cx,
                        |s, _, cx| s.submit(cx),
                    )
                    .primary(),
                ),
            )
    }
}
impl Render for Chat {
    fn render(&mut self, win: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.shown
            && !self.locked()
            && let Some(room) = self.target.take()
        {
            self.open(room, cx);
        }
        let mut frame = div().size_full().min_h_0().flex().flex_col().gap_2();
        if self.notification_error {
            frame = frame.child(div().text_sm().child(text(
                cx,
                "Windows 알림을 표시할 수 없습니다.",
                "Windows notifications are unavailable.",
            )));
        }
        if self.reconnecting {
            frame = frame.child(div().text_sm().child(text(
                cx,
                "실시간 연결을 복구하는 중입니다.",
                "Reconnecting to live chat…",
            )));
        }
        if let Some(err) = &self.error {
            frame = frame.child(div().text_color(palette(cx).danger).child(err.clone()));
        }
        frame.child(div().flex_1().min_h_0().child(match self.page {
            Page::List => self.list_view(cx),
            Page::Room => self.room_view(win, cx),
            Page::Create | Page::Invite => self.picker_view(cx),
        }))
    }
}
