fn main() {
    let commands =
        tauri_build::AppManifest::new().commands(&["chat_notification", "sync_notifications"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
        .expect("Tauri 빌드");
}
