use super::*;

#[derive(Deserialize)]
struct Settings {
    days: u32,
    version: i32,
}
pub(super) struct Policy {
    client: Client,
    settings: Option<Settings>,
    choice: Option<u32>,
    busy: bool,
    pending: Option<Value>,
    error: Option<String>,
}
impl Policy {
    pub(super) fn new(client: Client, cx: &mut Context<Self>) -> Self {
        let mut s = Self {
            client,
            settings: None,
            choice: None,
            busy: false,
            pending: None,
            error: None,
        };
        s.load(cx);
        s
    }
    fn load(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.choice = None;
        let client = self.client.clone();
        native::run(
            cx,
            move || client.get::<Settings>(&format!("{API}?view=retention")),
            |s, result, _| {
                s.busy = false;
                match result {
                    Ok(settings) => {
                        s.settings = Some(settings);
                        s.error = None
                    }
                    Err(e) => {
                        s.settings = None;
                        s.error = Some(e.message())
                    }
                }
            },
        );
        cx.notify();
    }
    fn save(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let (Some(previous), Some(days)) = (&self.settings, self.choice) else {
            return;
        };
        let payload=self.pending.get_or_insert_with(||json!({"action":"retention","version":previous.version,"days":days,"requestId":Uuid::new_v4()})).clone();
        self.busy = true;
        let client = self.client.clone();
        native::run(
            cx,
            move || client.post::<Settings>(API, &payload),
            |s, r, cx| {
                s.busy = false;
                match r {
                    Ok(new) => {
                        s.settings = Some(new);
                        s.choice = None;
                        s.pending = None;
                        s.error = None;
                    }
                    Err(e) => {
                        if e.status().is_some_and(|status| status < 500) {
                            s.pending = None;
                            s.choice = None;
                        }
                        if e.status() == Some(409) {
                            s.settings = None;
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
impl Render for Policy {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let mut view = div()
            .id("chat-policy")
            .size_full()
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap_3();
        if let Some(e) = &self.error {
            view = view.child(div().text_color(palette(cx).danger).child(e.clone()));
        }
        if let Some(current) = &self.settings {
            view = view.child(div().text_lg().font_weight(FontWeight::SEMIBOLD).child(
                if current.days == 0 {
                    text(cx, "현재 무기한 보관", "Current retention: forever")
                } else {
                    text(cx, "현재 30일 보관", "Current retention: 30 days")
                },
            ));
            if let Some(days) = self.choice {
                view=view.child(if days==30{text(cx,"모든 대화방에서 발송한 지 30일이 지난 메시지도 삭제됩니다. 삭제한 메시지는 복구할 수 없습니다.","Messages older than 30 days will be deleted from every conversation, including existing history. Deletion is permanent.")}else{text(cx,"남아 있는 메시지와 새 메시지를 무기한 보관합니다.","Existing and new messages will be kept indefinitely.")})
                    .child(bar().child(action("cancel-retention",text(cx,"취소","Cancel"),self.busy||self.pending.is_some(),cx,|s,_,cx|{s.choice=None;cx.notify();}))
                    .child(action("save-retention", if self.pending.is_some(){text(cx,"같은 요청 재시도","Retry request")}else if days==30{text(cx,"30일 보관 적용","Apply 30-day retention")}else{text(cx,"무기한 보관 적용","Keep indefinitely")},self.busy,cx,|s,_,cx|s.save(cx)).primary()));
            } else {
                let days = if current.days == 0 { 30 } else { 0 };
                view = view.child(bar().child(action(
                    "choose-retention",
                    if days == 30 {
                        text(cx, "30일로 변경", "Change to 30 days")
                    } else {
                        text(cx, "무기한으로 변경", "Keep indefinitely")
                    },
                    self.busy,
                    cx,
                    move |s, _, cx| {
                        s.choice = Some(days);
                        cx.notify();
                    },
                )));
            }
        }
        if self.choice.is_none() {
            view = view.child(bar().child(action(
                "load-retention",
                text(cx, "새로고침", "Refresh"),
                self.busy,
                cx,
                |s, _, cx| s.load(cx),
            )));
        }
        view
    }
}
