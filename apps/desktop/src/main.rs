#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{Url, WebviewUrl, WebviewWindowBuilder, webview::NewWindowResponse};

#[cfg(windows)]
mod notifications;
#[cfg(windows)]
type Alerts = std::sync::Mutex<Option<notifications::Notifications>>;

#[cfg(windows)]
#[tauri::command]
fn chat_notification(
    state: tauri::State<'_, Alerts>,
    room: uuid::Uuid,
    title: String,
    sender: String,
) -> Result<(), String> {
    if title.chars().count() > 80 || sender.chars().count() > 100 {
        return Err("알림 입력을 확인하세요.".into());
    }
    let mut guard = state.lock().map_err(|_| "알림 상태 오류")?;
    let alerts = guard.as_mut().ok_or("Windows 알림을 사용할 수 없습니다.")?;
    alerts
        .show(room, &title, &sender)
        .map_err(|_| "알림을 표시하지 못했습니다.".into())
}
#[cfg(windows)]
#[tauri::command]
fn sync_notifications(state: tauri::State<'_, Alerts>, unread: Vec<uuid::Uuid>) {
    if let Ok(mut guard) = state.lock()
        && let Some(alerts) = guard.as_mut()
    {
        alerts.reconcile(&unread);
    }
}

fn portal_url() -> Result<Url, Box<dyn std::error::Error>> {
    let url = Url::parse(option_env!("AX_PORTAL_URL").unwrap_or("http://localhost:3190/"))?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(url.scheme() == "https" || (loopback && url.scheme() == "http"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("AX_PORTAL_URL에는 포털의 HTTPS 주소 또는 로컬 개발 주소를 지정하세요".into());
    }
    Ok(url)
}

fn main() {
    #[cfg(windows)]
    notifications::identify_process();
    let builder = tauri::Builder::default();
    #[cfg(all(windows, not(feature = "client-test")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        use tauri::Manager;
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }));
    #[cfg(windows)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        chat_notification,
        sync_notifications
    ]);
    builder
        .setup(|app| {
            let portal = portal_url()?;
            let origin = portal.origin();
            let consent = portal.join("/desktop-link")?;
            #[cfg(windows)]
            {
                use tauri::{Manager, ipc::CapabilityBuilder};
                app.add_capability(
                    CapabilityBuilder::new("chat-alerts")
                        .window("main")
                        .local(false)
                        .remote(format!("{}/*", origin.ascii_serialization()))
                        .permission("allow-chat-notification")
                        .permission("allow-sync-notifications"),
                )?;
            }
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(portal))
                .title("AX Workspace")
                .inner_size(1152.0, 736.0)
                .initialization_script(
                    "Object.defineProperty(window, '__AX_WINDOWS__', { value: true });",
                )
                .on_new_window(move |url, _| {
                    if url == consent {
                        let _ = open::that(consent.as_str());
                    }
                    NewWindowResponse::Deny
                })
                .on_navigation(move |url| url.origin() == origin)
                .build()?;
            #[cfg(windows)]
            {
                use tauri::Manager;
                let alerts = notifications::Notifications::start()
                    .ok()
                    .map(|(alerts, rx)| {
                        tauri::async_runtime::spawn(async move {
                            while let Ok(room) = rx.recv().await {
                                let valid =
                                    window.state::<Alerts>().lock().ok().is_some_and(|g| {
                                        g.as_ref().is_some_and(|a| a.posted(room))
                                    });
                                if valid {
                                    let _ = window.unminimize();
                                    let _ = window.set_focus();
                                    let _ = window
                                        .eval(format!("location.assign('/chat?room={room}')"));
                                }
                            }
                        });
                        alerts
                    });
                app.manage(std::sync::Mutex::new(alerts));
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("AX Workspace 창을 열 수 없습니다");
}
