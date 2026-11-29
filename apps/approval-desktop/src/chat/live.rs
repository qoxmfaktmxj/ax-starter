use super::*;
use crate::api::{Session, local_origin};
use async_net::TcpStream;
use async_tungstenite::{
    WebSocketStream, client_async_with_config,
    tungstenite::{self, client::IntoClientRequest, protocol::WebSocketConfig},
};
use futures_lite::{StreamExt, future};
use std::{
    net::Ipv4Addr,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Event {
    Ready {
        #[serde(rename = "employeeId")]
        employee_id: Option<Uuid>,
    },
    Sync,
    Rooms {
        room: Option<RoomRow>,
    },
    Room {
        room: Option<RoomRow>,
        #[serde(rename = "roomId")]
        room_id: Uuid,
    },
    Message {
        notify: Option<bool>,
        room: Option<RoomRow>,
        #[serde(rename = "roomId")]
        room_id: Uuid,
        message: Message,
    },
}
enum Lost {
    Disconnected,
    Expired,
    Forbidden,
}

#[derive(PartialEq, Eq, Debug)]
enum Delivery {
    Append,
    Duplicate,
    Gap,
}
fn delivery(last: Option<i32>, next: i32) -> Delivery {
    match last {
        Some(seq) if next <= seq => Delivery::Duplicate,
        Some(seq) if next != seq + 1 => Delivery::Gap,
        _ => Delivery::Append,
    }
}
async fn connect(session: &Session) -> Result<WebSocketStream<TcpStream>, Lost> {
    let origin = local_origin();
    let port = origin
        .strip_prefix("http://localhost:")
        .and_then(|p| p.parse::<u16>().ok())
        .ok_or(Lost::Disconnected)?;
    let mut req = format!("ws://localhost:{port}/api/chat/live")
        .into_client_request()
        .map_err(|_| Lost::Disconnected)?;
    let headers = req.headers_mut();
    headers.insert("origin", origin.parse().map_err(|_| Lost::Disconnected)?);
    if let Some(token) = &session.bearer {
        headers.insert(
            "authorization",
            format!("Bearer {token}")
                .parse()
                .map_err(|_| Lost::Disconnected)?,
        );
    } else {
        headers.insert(
            "cookie",
            session.cookie.parse().map_err(|_| Lost::Disconnected)?,
        );
    }
    let stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
        .await
        .map_err(|_| Lost::Disconnected)?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(65536))
        .max_frame_size(Some(65536));
    client_async_with_config(req, stream, Some(config))
        .await
        .map(|(socket, _)| socket)
        .map_err(|e| match e {
            tungstenite::Error::Http(r) if r.status() == 401 => Lost::Expired,
            tungstenite::Error::Http(r) if r.status() == 403 => Lost::Forbidden,
            _ => Lost::Disconnected,
        })
}

impl Chat {
    pub(super) fn connect_live(&mut self, cx: &mut Context<Self>) {
        if self.socket.is_some() {
            return;
        }
        let session = self.client.session.clone();
        self.socket = Some(cx.spawn(async move |weak, cx| {
            let mut attempts = 0;
            loop {
                let timeout = cx.background_executor().timer(Duration::from_secs(8));
                let connection = future::or(connect(&session), async {
                    timeout.await;
                    Err(Lost::Disconnected)
                })
                .await;
                let started = Instant::now();
                let lost = match connection {
                    Err(reason) => reason,
                    Ok(mut socket) => loop {
                        let timeout = cx.background_executor().timer(Duration::from_secs(75));
                        let frame = future::or(socket.next(), async {
                            timeout.await;
                            None
                        })
                        .await;
                        match frame {
                            Some(Ok(tungstenite::Message::Text(raw))) => {
                                let Ok(event) = serde_json::from_str(&raw) else {
                                    break Lost::Disconnected;
                                };
                                if weak.update(cx, |s, cx| s.on_event(event, cx)).is_err() {
                                    return;
                                }
                            }
                            Some(Ok(
                                tungstenite::Message::Ping(_) | tungstenite::Message::Pong(_),
                            )) => continue,
                            Some(Ok(tungstenite::Message::Close(Some(frame)))) => {
                                break match u16::from(frame.code) {
                                    4401 => Lost::Expired,
                                    4403 => Lost::Forbidden,
                                    _ => Lost::Disconnected,
                                };
                            }
                            _ => break Lost::Disconnected,
                        }
                    },
                };
                match lost {
                    Lost::Expired => {
                        let _ = weak.update(cx, |_, cx| {
                            cx.global_mut::<native::AuthState>().expired = true
                        });
                        return;
                    }
                    Lost::Forbidden => {
                        let _ = weak.update(cx, |s, cx| {
                            s.change_page(Page::List);
                            s.room = None;
                            s.current = None;
                            s.rooms.clear();
                            s.notifications.take();
                            cx.emit(UnreadChanged);
                            s.found = None;
                            s.selected.clear();
                            s.me = None;
                            s.reconnecting = false;
                            s.error = Some(text(
                                cx,
                                "채팅을 사용할 권한이 없습니다.",
                                "Chat access is unavailable.",
                            ));
                            cx.notify();
                        });
                        return;
                    }
                    Lost::Disconnected => {
                        if weak
                            .update(cx, |s, cx| {
                                s.reconnecting = true;
                                cx.notify();
                            })
                            .is_err()
                        {
                            return;
                        }
                    }
                }
                if started.elapsed() > Duration::from_secs(15) {
                    attempts = 0;
                }
                let wait = Duration::from_millis(
                    500 * (1u64 << attempts) + u64::from(Uuid::new_v4().as_bytes()[0]),
                );
                attempts = (attempts + 1).min(5);
                cx.background_executor().timer(wait).await;
            }
        }));
    }
    fn sync(&mut self, cx: &mut Context<Self>) {
        if self.refreshing {
            self.sync_again = true;
        } else {
            self.refresh(cx);
        }
    }
    fn on_event(&mut self, event: Event, cx: &mut Context<Self>) {
        match event {
            Event::Ready { employee_id } => {
                self.me = employee_id.or(self.me);
                self.reconnecting = false;
                self.refresh_rooms(cx);
                if self.page == Page::Room {
                    self.sync(cx);
                }
            }
            Event::Sync => {
                self.arriving.clear();
                self.room = None;
                self.revision += 1;
                self.refreshing = false;
                self.sync_again = false;
                self.searching = false;
                self.refresh_rooms(cx);
                if self.page == Page::Room {
                    self.refresh(cx);
                }
            }
            Event::Rooms { room } => {
                if let Some(room) = room {
                    self.summary(room, false, cx);
                } else {
                    self.refresh_rooms(cx);
                }
            }
            Event::Room { room_id, room } => {
                if let Some(room) = room {
                    self.summary(room, true, cx);
                } else {
                    self.refresh_rooms(cx);
                }
                if self.page == Page::Room && self.current == Some(room_id) {
                    self.sync(cx);
                }
            }
            Event::Message {
                room_id,
                message,
                notify,
                room,
            } => {
                let was_seen = self.seen.entry(room_id).or_default();
                if message.seq <= *was_seen {
                    return;
                }
                *was_seen = message.seq;
                let unread = room.as_ref().is_none_or(|r| r.unread > 0);
                if let Some(room) = room {
                    self.summary(room, true, cx);
                } else if !self.reading(room_id) {
                    self.refresh_rooms(cx);
                }
                let mode = self
                    .rooms
                    .iter()
                    .find(|r| r.id == room_id)
                    .map(|r| r.notification_mode)
                    .unwrap_or_default();
                if mode.allows(message.mentioned)
                    && notify.unwrap_or(true)
                    && unread
                    && self.me.is_some_and(|me| me != message.sender_id)
                    && !self.reading(room_id)
                    && let Some(n) = &mut self.notifications
                {
                    let title = self
                        .rooms
                        .iter()
                        .find(|r| r.id == room_id)
                        .map(|r| r.title.as_str())
                        .unwrap_or("ISU Workspace");
                    let detail = if message.mentioned {
                        text(
                            cx,
                            &format!("{}님이 나를 멘션했습니다.", message.sender),
                            &format!("{} mentioned you", message.sender),
                        )
                    } else {
                        text(
                            cx,
                            &format!("{}님이 메시지를 보냈습니다.", message.sender),
                            &format!("New message from {}", message.sender),
                        )
                    };
                    self.notification_error = n.show(room_id, title, &detail).is_err();
                }
                if self.page == Page::Room
                    && self.current == Some(room_id)
                    && self.cursors.is_empty()
                {
                    self.receive_message(message, cx);
                }
            }
        }
        cx.notify();
    }
    pub(super) fn receive_message(&mut self, msg: Message, cx: &mut Context<Self>) {
        if self.refreshing {
            if self.arriving.len() < 100 {
                self.arriving.push(msg);
            } else {
                self.sync_again = true;
            }
            return;
        }
        let Some(room) = &mut self.room else {
            self.sync(cx);
            return;
        };
        match delivery(room.messages.last().map(|m| m.seq), msg.seq) {
            Delivery::Duplicate => return,
            Delivery::Gap => {
                self.sync(cx);
                return;
            }
            Delivery::Append => {}
        }
        let (id, seq) = (room.id, msg.seq);
        let at_end = self.scroll.max_offset().height + self.scroll.offset().y < px(36.);
        room.messages.push(msg);
        if room.messages.len() > 50 {
            room.messages.remove(0);
            room.has_older = true;
        }
        if at_end {
            self.scroll.scroll_to_bottom();
        }
        self.acknowledge(id, seq, cx);
    }
    pub(super) fn acknowledge(&mut self, id: Uuid, last: i32, cx: &mut Context<Self>) {
        if last <= self.read_through || !self.reading(id) {
            return;
        }
        let client = self.client.clone();
        self.read_through = last;
        native::run(
            cx,
            move || client.put::<Value>(API, &json!({"roomId":id,"through":last})),
            move |s, r, _| {
                if r.is_err() && s.current == Some(id) && s.read_through == last {
                    s.read_through = 0;
                }
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::{Delivery, delivery};
    #[test]
    fn push_order_honors_the_first_visible_sequence_and_reconciles_gaps() {
        assert_eq!(delivery(None, 54), Delivery::Append);
        assert_eq!(delivery(Some(54), 54), Delivery::Duplicate);
        assert_eq!(delivery(Some(54), 53), Delivery::Duplicate);
        assert_eq!(delivery(Some(54), 55), Delivery::Append);
        assert_eq!(delivery(Some(54), 56), Delivery::Gap);
    }
}
