#![windows_subsystem = "windows"]
use isu_approvals::{api, vault};
mod native;
mod sso;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
mod chat;
mod erp;
mod home;
mod hr;
mod login;
mod mail;
mod routes;
mod ui;
mod workflow;

use api::{Api, Failure, Session};
use gpui::{prelude::*, *};
use gpui_component::WindowExt;
use native::{AuthState, Client, Navigation, Route};
use routes::Area;
use std::collections::HashMap;
use ui::{button, palette, text};

#[derive(Clone, Copy)]
enum Exit {
    Close,
    SignOut,
}
struct Workspace {
    api: Api,
    login: Option<login::Form>,
    client: Option<Client>,
    route: Route,
    pages: HashMap<Route, AnyView>,
    chat: Option<Entity<chat::Chat>>,
    last: HashMap<Area, Route>,
    busy: bool,
    error: Option<String>,
    expired: Option<String>,
    revision: u64,
    nav_request: u64,
    title_dark: Option<bool>,
    grant: Option<(Arc<sso::Grant>, Arc<AtomicBool>)>,
}
impl Workspace {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        native::reset_session(cx);
        cx.observe_global_in::<AuthState>(window, |this, win, cx| {
            if !cx.global::<AuthState>().expired {
                return;
            }
            let recovery = native::recovery(cx);
            this.pages.clear();
            this.chat = None;
            this.last.clear();
            this.client = None;
            this.busy = false;
            if win.has_active_dialog(cx) {
                win.close_all_dialogs(cx);
            }
            this.route = Route::Home;
            this.expired = Some(recovery);
            this.error = vault::Store::Workspace.clear().err();
            native::reset_session(cx);
            cx.notify()
        })
        .detach();
        cx.observe_global::<Navigation>(|this, cx| {
            let nav = cx.global::<Navigation>();
            if nav.revision == this.revision {
                return;
            }
            this.revision = nav.revision;
            if let Some(route) = nav.route {
                this.navigate(route, cx)
            }
        })
        .detach();
        let owner = cx.weak_entity();
        window.on_window_should_close(cx, move |win, cx| {
            if win.has_active_dialog(cx) {
                return false;
            }
            if native::writing() {
                let _ = owner.update(cx, |this, cx| {
                    this.error = Some(text(
                        cx,
                        "서버 처리 후 창을 닫으세요.",
                        "Wait for the server operation before closing.",
                    ));
                    cx.notify()
                });
                return false;
            }
            let recovering = owner
                .read_with(cx, |this, _| {
                    this.expired.as_ref().is_some_and(|v| !v.is_empty())
                })
                .unwrap_or(false);
            if !recovering && native::recovery(cx).is_empty() {
                return true;
            }
            let _ = owner.update(cx, |this, cx| this.confirm_exit(Exit::Close, win, cx));
            false
        });
        let mut s = Self {
            api: Api::new(),
            login: None,
            client: None,
            route: Route::Home,
            pages: HashMap::new(),
            chat: None,
            last: HashMap::new(),
            busy: false,
            error: None,
            expired: None,
            revision: 0,
            nav_request: 0,
            title_dark: None,
            grant: None,
        };
        match vault::Store::Workspace.read() {
            Ok(Some(session)) => s.connect(move |_| Ok(session), cx),
            Err(e) => s.error = Some(e),
            _ => {}
        }
        s
    }
    fn connect(
        &mut self,
        authenticate: impl FnOnce(&Api) -> Result<Session, Failure> + Send + 'static,
        cx: &mut Context<Self>,
    ) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.error = None;
        let api = self.api.clone();
        native::run(
            cx,
            move || {
                let session = authenticate(&api)?;
                let client = match Client::connect(api.clone(), session.clone()) {
                    Ok(client) => client,
                    Err(Failure::Denied) => {
                        let _ = api.logout(&session);
                        let _ = vault::Store::Workspace.clear();
                        return Err(Failure::Denied);
                    }
                    Err(error) => return Err(error),
                };
                if let Err(error) = vault::Store::Workspace.save(&client.session) {
                    let _ = api.logout(&session);
                    return Err(Failure::Other(error));
                }
                Ok(client)
            },
            |this, r, cx| {
                this.busy = false;
                match r {
                    Ok(c) => {
                        this.login = None;
                        this.client = Some(c);
                        this.route = Route::Home;
                        this.revision = 0;
                        native::reset_session(cx)
                    }
                    Err(Failure::InvalidCredentials) => {
                        this.error = Some(text(
                            cx,
                            "아이디 또는 비밀번호를 확인하세요.",
                            "Check your username and password.",
                        ))
                    }
                    Err(e) => this.error = Some(e.message()),
                }
            },
        );
        cx.notify()
    }
    fn start_sso(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.login = None;
        self.error = None;
        self.busy = true;
        let api = self.api.clone();
        native::run(
            cx,
            move || sso::Grant::start(api),
            |this, r, cx| {
                let grant = match r {
                    Ok(g) => Arc::new(g),
                    Err(e) => {
                        this.busy = false;
                        this.error = Some(e.message());
                        return;
                    }
                };
                let cancel = Arc::new(AtomicBool::new(false));
                this.grant = Some((grant.clone(), cancel.clone()));
                if let Err(e) = grant.open_browser() {
                    this.error = Some(e.message())
                }
                let check = cancel.clone();
                native::run(
                    cx,
                    move || grant.wait(&cancel),
                    move |this, out, cx| {
                        if check.load(Ordering::Acquire) {
                            if let Ok(Some(s)) = out {
                                let api = this.api.clone();
                                cx.background_executor()
                                    .spawn(async move {
                                        let _ = api.logout(&s);
                                    })
                                    .detach();
                            }
                            return;
                        }
                        this.grant = None;
                        this.busy = false;
                        match out {
                            Ok(Some(s)) => this.connect(move |_| Ok(s), cx),
                            Ok(None) => {}
                            Err(e) => this.error = Some(e.message()),
                        }
                    },
                );
            },
        );
        cx.notify()
    }
    fn cancel_sso(&mut self, cx: &mut Context<Self>) {
        if let Some((_, flag)) = self.grant.take() {
            flag.store(true, Ordering::Release);
        }
        self.busy = false;
        self.error = None;
        cx.notify()
    }
    fn navigate(&mut self, route: Route, cx: &mut Context<Self>) {
        let Some(c) = self.client.clone() else { return };
        if !route.allowed(&c) {
            return;
        }
        let room = (route == Route::Chat)
            .then(|| native::take_target(route, cx))
            .flatten()
            .and_then(|s| uuid::Uuid::parse_str(&s).ok());
        self.nav_request += 1;
        let seq = self.nav_request;
        native::run(
            cx,
            move || Client::connect(c.api, c.session),
            move |this, res, cx| {
                if seq != this.nav_request {
                    return;
                }
                match res {
                    Ok(c) => {
                        if this.client.as_ref().is_some_and(|old| old.me != c.me) {
                            let draft = native::recovery(cx);
                            this.pages.clear();
                            this.chat = None;
                            this.last.clear();
                            native::reset_session(cx);
                            this.expired = (!draft.is_empty()).then_some(draft);
                            this.revision = 0;
                        }
                        this.route = if route.allowed(&c) {
                            route
                        } else {
                            Route::Home
                        };
                        if let Some(chat) = &this.chat {
                            let shown = this.route == Route::Chat;
                            chat.update(cx, |s, cx| {
                                if let Some(id) = room {
                                    s.focus_room(id);
                                }
                                s.set_shown(shown, cx);
                                cx.notify();
                            });
                        }
                        this.error = None;
                        this.client = Some(c);
                        this.last.insert(this.route.area(), this.route);
                        if route == Route::Home {
                            this.pages.remove(&route);
                        }
                        if let Some(page) = this.pages.get(&this.route) {
                            App::notify(cx, page.entity_id())
                        }
                    }
                    Err(Failure::Denied) => cx.global_mut::<AuthState>().expired = true,
                    Err(e) => this.error = Some(e.message()),
                }
            },
        )
    }
    fn logout(&mut self, cx: &mut Context<Self>) {
        let Some(c) = self.client.clone() else { return };
        if self.busy {
            return;
        }
        if native::writing() {
            self.error = Some(text(
                cx,
                "서버 처리 후 로그아웃하세요.",
                "Wait for the server operation before signing out.",
            ));
            cx.notify();
            return;
        }
        self.busy = true;
        self.error = None;
        native::run(
            cx,
            move || {
                if let Err(e) = c.api.logout(&c.session) {
                    if matches!(c.get::<native::Me>("/api/me"), Err(Failure::Expired)) {
                        return Err(Failure::Expired);
                    }
                    return Err(e);
                }
                Ok(vault::Store::Workspace.clear().err())
            },
            |this, r, cx| {
                this.busy = false;
                match r {
                    Ok(msg) => {
                        this.pages.clear();
                        this.chat = None;
                        this.last.clear();
                        this.client = None;
                        this.route = Route::Home;
                        this.error = msg;
                        this.revision = 0;
                        native::reset_session(cx)
                    }
                    Err(e) => this.error = Some(e.message()),
                }
            },
        );
    }
    fn choose_settings(&mut self, dark: bool, english: bool, cx: &mut Context<Self>) {
        self.error = ui::set_preferences(dark, english, cx).err();
        cx.notify()
    }
    fn settings(&self, cx: &Context<Self>) -> Div {
        let p = palette(cx);
        let pref = ui::prefs(cx);
        let row = |title: String| {
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap_3()
                .py_3()
                .border_b_1()
                .border_color(p.line)
                .child(title)
        };
        let choice = |id: &'static str, title: String, d, e, selected| {
            button(
                id,
                title,
                cx.listener(move |this, _, _, cx| this.choose_settings(d, e, cx)),
            )
            .when(selected, |s| s.bg(p.selected).font_weight(FontWeight::BOLD))
        };
        div()
            .flex()
            .flex_col()
            .max_w(px(620.))
            .child(
                row(text(cx, "화면 테마", "Appearance")).child(
                    div()
                        .flex()
                        .gap_2()
                        .child(choice(
                            "light",
                            text(cx, "라이트", "Light"),
                            false,
                            pref.english,
                            !pref.dark,
                        ))
                        .child(choice(
                            "dark",
                            text(cx, "다크", "Dark"),
                            true,
                            pref.english,
                            pref.dark,
                        )),
                ),
            )
            .child(
                row(text(cx, "언어", "Language")).child(
                    div()
                        .flex()
                        .gap_2()
                        .child(choice(
                            "korean",
                            "한국어".into(),
                            pref.dark,
                            false,
                            !pref.english,
                        ))
                        .child(choice(
                            "english",
                            "English".into(),
                            pref.dark,
                            true,
                            pref.english,
                        )),
                ),
            )
            .child(
                row(text(cx, "브랜드 색상", "Brand")).child(
                    div().flex().gap_2().children(
                        [
                            (false, "cobalt", "코발트", "Cobalt"),
                            (true, "isu", "ISU", "ISU"),
                        ]
                        .into_iter()
                        .map(|(isu, id, ko, en)| {
                            button(
                                id,
                                text(cx, ko, en),
                                cx.listener(move |this, _, _, cx| {
                                    this.error = ui::set_style(isu, pref.compact, cx).err();
                                    cx.notify()
                                }),
                            )
                            .when(pref.isu == isu, |s| {
                                s.bg(p.selected).font_weight(FontWeight::BOLD)
                            })
                        }),
                    ),
                ),
            )
            .child(
                row(text(cx, "표 밀도", "Table density")).child(
                    div().flex().gap_2().children(
                        [
                            (false, "regular", "기본", "Default"),
                            (true, "compact", "촘촘하게", "Compact"),
                        ]
                        .into_iter()
                        .map(|(compact, id, ko, en)| {
                            button(
                                id,
                                text(cx, ko, en),
                                cx.listener(move |this, _, _, cx| {
                                    this.error = ui::set_style(pref.isu, compact, cx).err();
                                    cx.notify()
                                }),
                            )
                            .when(pref.compact == compact, |s| {
                                s.bg(p.selected).font_weight(FontWeight::BOLD)
                            })
                        }),
                    ),
                ),
            )
            .child(
                row(text(cx, "로그인 계정", "Account")).child(
                    self.client
                        .as_ref()
                        .map(|c| c.session.username.clone())
                        .unwrap_or_default(),
                ),
            )
            .child(div().mt_4().flex().child(button(
                "signout",
                text(cx, "로그아웃", "Sign out"),
                cx.listener(|this, _, win, cx| {
                    if native::recovery(cx).is_empty() {
                        this.logout(cx)
                    } else {
                        this.confirm_exit(Exit::SignOut, win, cx)
                    }
                }),
            )))
    }
    fn page(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if self.route == Route::Settings {
            return self.settings(cx).into_any_element();
        }
        let Some(c) = self.client.clone() else {
            return div().into_any_element();
        };
        let route = self.route;
        if route == Route::Chat {
            return self
                .chat
                .as_ref()
                .expect("authorized chat")
                .clone()
                .into_any_element();
        }
        self.pages
            .entry(route)
            .or_insert_with(|| match route {
                Route::Home => home::view(c, cx),
                Route::Profile | Route::Employees | Route::Organization | Route::Training => {
                    hr::view(route, c, window, cx)
                }
                Route::PurchaseRequests | Route::PurchaseOrders | Route::Receipts => {
                    erp::view(route, c, window, cx)
                }
                Route::Submitted | Route::Approvals | Route::Policies | Route::Audit => {
                    workflow::view(route, c, window, cx)
                }
                Route::Mail => mail::view(route, c, window, cx),
                Route::ChatRetention => chat::policy_view(c, cx),
                Route::Chat => unreachable!(),
                Route::Design => ui::design_page(c, window, cx),
                Route::Settings => unreachable!(),
            })
            .clone()
            .into_any_element()
    }
    fn confirm_exit(&self, exit: Exit, win: &mut Window, cx: &mut Context<Self>) {
        let owner = cx.weak_entity();
        let label = match exit {
            Exit::Close => text(cx, "버리고 닫기", "Discard and close"),
            Exit::SignOut => text(cx, "버리고 로그아웃", "Discard and sign out"),
        };
        let title = text(cx, "저장하지 않은 입력이 있습니다", "Unsaved changes");
        ui::confirm_discard(win, cx, title, label, move |win, cx| match exit {
            Exit::Close => win.remove_window(),
            Exit::SignOut => {
                let _ = owner.update(cx, |this, cx| this.logout(cx));
            }
        });
    }
    fn recovery_panel(&self, raw: &str, cx: &Context<Self>) -> Div {
        let p = palette(cx);
        let mut panel = div()
            .m_auto()
            .w(px(440.))
            .max_w_full()
            .p_6()
            .bg(p.panel)
            .border_1()
            .border_color(p.line)
            .rounded_md()
            .flex()
            .flex_col()
            .gap_4();
        let reauth = self.client.is_none();
        panel = panel.child(div().text_xl().child(if reauth {
            text(cx, "세션이 만료되었습니다", "Session expired")
        } else {
            text(cx, "권한이 변경되었습니다", "Permissions changed")
        }));
        if !raw.is_empty() {
            let value = raw.to_owned();
            panel = panel
                .child(text(
                    cx,
                    "직접 작성한 내용을 복사한 뒤 계속하세요.",
                    "Copy your unsaved input before continuing.",
                ))
                .child(
                    div()
                        .id("recover-text")
                        .max_h(px(140.))
                        .overflow_y_scroll()
                        .text_color(p.muted)
                        .child(raw.to_owned()),
                )
                .child(button(
                    "copy",
                    text(cx, "입력 복사", "Copy input"),
                    move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(value.clone())),
                ));
        }
        panel = panel.child(button(
            "continue",
            if reauth {
                text(cx, "로그인으로", "Return to sign in")
            } else {
                text(cx, "계속", "Continue")
            },
            cx.listener(|this, _, _, cx| {
                this.expired = None;
                cx.notify()
            }),
        ));
        panel
    }
}
impl Render for Workspace {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = palette(cx);
        let prefs = ui::prefs(cx);
        if self.title_dark != Some(prefs.dark) {
            use raw_window_handle::{HasWindowHandle, RawWindowHandle};
            if let Ok(handle) = HasWindowHandle::window_handle(window) {
                if let RawWindowHandle::Win32(handle) = handle.as_raw() {
                    let dark = i32::from(prefs.dark);
                    unsafe {
                        if self.title_dark.is_none() {
                            use windows_sys::Win32::{
                                System::LibraryLoader::GetModuleHandleW,
                                UI::WindowsAndMessaging::{
                                    ICON_BIG, ICON_SMALL, LoadIconW, SendMessageW, WM_SETICON,
                                },
                            };
                            let icon =
                                LoadIconW(GetModuleHandleW(std::ptr::null()), 101 as *const u16);
                            if !icon.is_null() {
                                for size in [ICON_SMALL, ICON_BIG] {
                                    SendMessageW(
                                        handle.hwnd.get() as _,
                                        WM_SETICON,
                                        size as _,
                                        icon as _,
                                    );
                                }
                            }
                        }
                        windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute(
                            handle.hwnd.get() as _,
                            20,
                            (&dark as *const i32).cast(),
                            4,
                        );
                    }
                }
            }
            self.title_dark = Some(prefs.dark);
        }
        let root = div()
            .size_full()
            .flex()
            .bg(p.bg)
            .text_color(p.text)
            .font_family("Malgun Gothic")
            .text_base();
        if let Some(raw) = &self.expired {
            return root
                .child(self.recovery_panel(raw, cx))
                .children(gpui_component::Root::render_dialog_layer(window, cx));
        }
        let Some(c) = self.client.clone() else {
            let mut boxx = div()
                .m_auto()
                .w(px(330.))
                .p_4()
                .flex()
                .flex_col()
                .gap_2()
                .child(ui::logo(60.))
                .child(div().text_2xl().font_weight(FontWeight::BOLD).child(text(
                    cx,
                    "ISU 그룹웨어",
                    "ISU Workspace",
                )))
                .when(self.grant.is_none(), |d| {
                    d.child(self.password_form(window, cx)).child(button(
                        "sso",
                        text(cx, "SSO로 로그인", "Sign in with SSO"),
                        cx.listener(|this, _, _, cx| this.start_sso(cx)),
                    ))
                })
                .when_some(self.grant.as_ref(), |d, (grant, _)| {
                    d.child(text(
                        cx,
                        "브라우저에서 기기 코드를 확인하세요.",
                        "Confirm this device code in your browser.",
                    ))
                    .child(
                        div()
                            .font_weight(FontWeight::BOLD)
                            .text_xl()
                            .child(grant.code().to_owned()),
                    )
                    .child(button(
                        "sso-browser",
                        text(cx, "연결 페이지 열기", "Open connection page"),
                        cx.listener(|this, _, _, cx| {
                            if let Some((g, _)) = &this.grant {
                                this.error = g.open_browser().err().map(|e| e.message());
                                cx.notify()
                            }
                        }),
                    ))
                    .child(button(
                        "sso-cancel",
                        text(cx, "연결 취소", "Cancel connection"),
                        cx.listener(|this, _, _, cx| this.cancel_sso(cx)),
                    ))
                })
                .child(
                    div()
                        .flex()
                        .gap_2()
                        .child(button(
                            "login-theme",
                            if prefs.dark {
                                text(cx, "라이트 모드", "Light mode")
                            } else {
                                text(cx, "다크 모드", "Dark mode")
                            },
                            cx.listener(move |this, _, _, cx| {
                                this.choose_settings(!prefs.dark, prefs.english, cx)
                            }),
                        ))
                        .child(button(
                            "login-lang",
                            if prefs.english {
                                "한국어"
                            } else {
                                "English"
                            },
                            cx.listener(move |this, _, _, cx| {
                                this.choose_settings(prefs.dark, !prefs.english, cx)
                            }),
                        )),
                );
            if self.grant.is_some()
                && let Some(e) = &self.error
            {
                boxx = boxx.child(div().text_color(p.danger).child(e.clone()))
            }
            let blue = rgb(0x008fd4);
            let green = rgb(0x99ca3c);
            let highlight = rgb(0xddebc6);
            let middle = window.viewport_size().width * 0.88;
            let band = div()
                .absolute()
                .bottom_0()
                .left_0()
                .w_full()
                .h(px(5.))
                .flex()
                .bg(green)
                .child(div().h_full().w(middle - px(14.)).bg(blue))
                .child(div().h_full().w(px(14.)).bg(linear_gradient(
                    110.,
                    linear_color_stop(blue, 0.5),
                    linear_color_stop(highlight, 1.),
                )))
                .child(div().h_full().w(px(14.)).bg(linear_gradient(
                    110.,
                    linear_color_stop(highlight, 0.),
                    linear_color_stop(green, 0.5),
                )));
            return root.relative().child(boxx).child(band);
        };
        if self.chat.is_none() && Route::Chat.allowed(&c) {
            let chat = cx.new(|cx| chat::Chat::new(c.clone(), window, cx));
            chat.update(cx, |s, cx| s.set_shown(self.route == Route::Chat, cx));
            cx.subscribe(&chat, |_, _, _: &chat::UnreadChanged, cx| cx.notify())
                .detach();
            self.chat = Some(chat);
        }
        let unread = self.chat.as_ref().map_or(0, |chat| chat.read(cx).unread());
        let area = self.route.area();
        let allowed = Route::ALL
            .into_iter()
            .chain([Route::Design])
            .filter(|r| r.allowed(&c))
            .collect::<Vec<_>>();
        let mut rail = div()
            .id("workspace-areas")
            .overflow_y_scroll()
            .w(px(76.))
            .h_full()
            .flex_shrink_0()
            .bg(p.rail)
            .border_r_1()
            .border_color(p.line)
            .flex()
            .flex_col()
            .items_center()
            .gap_1()
            .py_3()
            .child(
                div()
                    .h(px(48.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(ui::logo(38.)),
            );
        for (i, item) in Area::ALL.into_iter().enumerate() {
            let Some(destination) = self
                .last
                .get(&item)
                .copied()
                .filter(|r| allowed.contains(r))
                .or_else(|| allowed.iter().copied().find(|r| r.area() == item))
            else {
                continue;
            };
            let (ko, en) = item.name();
            rail = rail.child(
                div()
                    .id(("area", i))
                    .relative()
                    .tab_index(0)
                    .focus(|s| s.border_1().border_color(p.accent))
                    .w(px(66.))
                    .h(px(55.))
                    .flex_shrink_0()
                    .rounded_md()
                    .cursor_pointer()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .items_center()
                    .justify_center()
                    .when(item == area, |s| s.bg(p.selected).text_color(p.accent))
                    .hover(|s| s.bg(p.selected))
                    .on_click(move |_, _, cx| native::go(destination, None, cx))
                    .when(item == Area::Chat && unread > 0, |item| {
                        item.child(
                            div()
                                .absolute()
                                .top(px(1.))
                                .right(px(1.))
                                .px_1()
                                .rounded_full()
                                .bg(p.text)
                                .text_color(p.bg)
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .child(if unread > 99 {
                                    "99+".to_string()
                                } else {
                                    unread.to_string()
                                }),
                        )
                    })
                    .child(
                        div()
                            .font_family("Segoe MDL2 Assets")
                            .text_lg()
                            .child(item.glyph()),
                    )
                    .child(
                        div()
                            .text_xs()
                            .font_weight(if item == area {
                                FontWeight::BOLD
                            } else {
                                FontWeight::NORMAL
                            })
                            .child(text(cx, ko, en)),
                    ),
            );
        }
        let (ak, ae) = area.name();
        let (tk, te) = self.route.name();
        let narrow = window.viewport_size().width < px(940.);
        let choices = if area == Area::Home {
            allowed
                .iter()
                .copied()
                .filter(|r| {
                    matches!(
                        r,
                        Route::Home
                            | Route::Training
                            | Route::Approvals
                            | Route::PurchaseOrders
                            | Route::Mail
                    )
                })
                .collect::<Vec<_>>()
        } else {
            allowed
                .iter()
                .copied()
                .filter(|r| r.area() == area)
                .collect()
        };
        let mut menu = div()
            .flex()
            .gap_1()
            .when(narrow, |s| s.flex_wrap())
            .when(!narrow, |s| s.flex_col());
        for (i, r) in choices.into_iter().enumerate() {
            let (k, e) = r.name();
            menu = menu.child(
                div()
                    .id(("destination", i))
                    .tab_index(0)
                    .focus(|s| s.border_1().border_color(p.accent))
                    .px_3()
                    .py_2()
                    .rounded_md()
                    .cursor_pointer()
                    .hover(|s| s.bg(p.selected))
                    .when(r == self.route, |s| {
                        s.bg(p.selected).font_weight(FontWeight::SEMIBOLD)
                    })
                    .on_click(move |_, _, cx| native::go(r, None, cx))
                    .child(text(cx, k, e)),
            );
        }
        let mut menu = Some(menu);
        let mut client = root.child(rail);
        if !narrow {
            client = client.child(
                div()
                    .w(px(182.))
                    .h_full()
                    .flex_shrink_0()
                    .p_3()
                    .border_r_1()
                    .border_color(p.line)
                    .bg(p.panel)
                    .child(
                        div()
                            .pl_3()
                            .py_3()
                            .text_lg()
                            .font_weight(FontWeight::BOLD)
                            .child(text(cx, ak, ae)),
                    )
                    .child(menu.take().unwrap()),
            );
        }
        let mut content = div()
            .size_full()
            .min_w_0()
            .min_h_0()
            .flex()
            .flex_col()
            .bg(p.bg);
        content = content.child(
            div()
                .h(px(52.))
                .px_5()
                .border_b_1()
                .border_color(p.line)
                .flex_shrink_0()
                .flex()
                .items_center()
                .justify_between()
                .child(div().text_sm().text_color(p.muted).child(text(
                    cx,
                    "ISU 그룹웨어",
                    "ISU Workspace",
                )))
                .child(div().text_sm().child(c.session.username.clone())),
        );
        if narrow {
            content = content.child(
                div()
                    .px_4()
                    .py_2()
                    .border_b_1()
                    .border_color(p.line)
                    .child(menu.take().unwrap()),
            )
        }
        let mut pane = div()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .flex()
            .flex_col()
            .px_5()
            .py_4()
            .gap_3()
            .child(
                div()
                    .text_2xl()
                    .font_weight(FontWeight::BOLD)
                    .child(text(cx, tk, te)),
            );
        if let Some(e) = &self.error {
            pane = pane.child(div().text_color(p.danger).child(e.clone()))
        }
        pane = pane.child(
            div()
                .flex_1()
                .min_h_0()
                .min_w_0()
                .child(self.page(window, cx)),
        );
        client
            .child(content.child(pane))
            .children(gpui_component::Root::render_dialog_layer(window, cx))
    }
}
impl Drop for Workspace {
    fn drop(&mut self) {
        if let Some((_, flag)) = &self.grant {
            flag.store(true, Ordering::Release)
        }
    }
}
fn main() {
    if std::env::args().any(|arg| arg == "--toast-activation") {
        return;
    }
    Application::new()
        .with_assets(gpui_component_assets::Assets)
        .run(|cx| {
            gpui_component::init(cx);
            chat::init(cx);
            ui::init(cx);
            cx.on_window_closed(|cx| {
                if cx.windows().is_empty() {
                    cx.quit()
                }
            })
            .detach();
            let bounds = Bounds::centered(None, size(px(1152.), px(736.)), cx);
            let options = WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                window_min_size: Some(size(px(720.), px(500.))),
                titlebar: Some(TitlebarOptions {
                    title: Some("ISU 그룹웨어".into()),
                    ..Default::default()
                }),
                ..Default::default()
            };
            cx.open_window(options, |w, cx| {
                let app = cx.new(|cx| Workspace::new(w, cx));
                cx.new(|cx| gpui_component::Root::new(app, w, cx))
            })
            .expect("Could not open ISU Workspace");
            cx.activate(true);
        })
}
