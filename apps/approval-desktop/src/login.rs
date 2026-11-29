use super::Workspace;
use crate::ui::text;
use gpui::{prelude::*, *};
use gpui_component::{
    Disableable,
    button::{Button, ButtonVariants},
    input::{Copy, Cut, Input, InputEvent, InputState},
};

pub(super) struct Form {
    username: Entity<InputState>,
    password: Entity<InputState>,
    focus_on_show: bool,
    _keyboard: [Subscription; 2],
}

impl Form {
    fn new(username: String, window: &mut Window, cx: &mut Context<Workspace>) -> Self {
        let username = cx.new(|cx| InputState::new(window, cx).default_value(username));
        let password = cx.new(|cx| InputState::new(window, cx).masked(true));
        let next = password.clone();
        let advance = cx.subscribe_in(&username, window, move |s, _, event, win, cx| {
            if !s.busy && matches!(event, InputEvent::PressEnter { secondary: false }) {
                next.focus_handle(cx).focus(win);
            }
        });
        let submit = cx.subscribe_in(&password, window, |s, _, event, win, cx| {
            if matches!(event, InputEvent::PressEnter { secondary: false }) {
                s.sign_in_with_password(win, cx);
            }
        });
        Self {
            username,
            password,
            focus_on_show: true,
            _keyboard: [advance, submit],
        }
    }
}

impl Workspace {
    fn sign_in_with_password(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy || self.client.is_some() || self.grant.is_some() {
            return;
        }
        let Some(form) = &self.login else {
            return;
        };
        let username = form.username.read(cx).value().trim().to_owned();
        let password = form.password.read(cx).value().to_string();
        if username.is_empty() || password.is_empty() {
            let (field, ko, en) = if username.is_empty() {
                (
                    &form.username,
                    "아이디를 입력하세요.",
                    "Enter your username.",
                )
            } else {
                (
                    &form.password,
                    "비밀번호를 입력하세요.",
                    "Enter your password.",
                )
            };
            self.error = Some(text(cx, ko, en));
            field.focus_handle(cx).focus(window);
            cx.notify();
            return;
        }
        // 재시도 시 아이디만 남긴다. 비밀번호 입력기의 실행 취소 기록도 함께 해제한다.
        self.login = Some(Form::new(username.clone(), window, cx));
        self.connect(move |api| api.login(&username, &password), cx);
    }

    pub(super) fn password_form(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let form = self
            .login
            .get_or_insert_with(|| Form::new(String::new(), window, cx));
        if !self.busy && form.focus_on_show {
            form.focus_on_show = false;
            let first = if form.username.read(cx).value().is_empty() {
                &form.username
            } else {
                &form.password
            };
            first.focus_handle(cx).focus(window);
        }
        div()
            .flex()
            .flex_col()
            .gap_2()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(div().text_sm().child(text(cx, "아이디", "Username")))
                    .child(Input::new(&form.username).disabled(self.busy)),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .capture_action(|_: &Copy, _, cx| cx.stop_propagation())
                    .capture_action(|_: &Cut, _, cx| cx.stop_propagation())
                    .child(div().text_sm().child(text(cx, "비밀번호", "Password")))
                    .child(Input::new(&form.password).disabled(self.busy)),
            )
            .when_some(self.error.as_ref(), |d, message| {
                d.child(
                    div()
                        .text_sm()
                        .text_color(crate::ui::palette(cx).danger)
                        .child(message.clone()),
                )
            })
            .child(
                Button::new("login")
                    .primary()
                    .disabled(self.busy)
                    .label(if self.busy {
                        text(cx, "연결 중", "Connecting…")
                    } else {
                        text(cx, "로그인", "Sign in")
                    })
                    .on_click(cx.listener(|this, _, win, cx| this.sign_in_with_password(win, cx))),
            )
    }
}
