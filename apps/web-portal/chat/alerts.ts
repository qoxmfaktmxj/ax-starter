type NativeBridge = {
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>;
};
function bridge(): NativeBridge | undefined {
  const app = window as Window & {
    __AX_WINDOWS__?: boolean;
    __TAURI_INTERNALS__?: NativeBridge;
  };
  return app.__AX_WINDOWS__ ? app.__TAURI_INTERNALS__ : undefined;
}
export function nativeAlerts() {
  return !!bridge();
}
export async function showAlert(room: string, title: string, sender: string) {
  const native = bridge();
  if (native) {
    await native.invoke("chat_notification", { room, title, sender });
    return;
  }
  if (!("Notification" in window) || Notification.permission !== "granted")
    return;
  const registration = await navigator.serviceWorker?.getRegistration();
  await registration?.showNotification(title, {
    body: sender,
    tag: "ax-room-" + room,
    data: { roomId: room },
    icon: "/pwa/icon-192.png",
  });
}
export async function syncAlerts(unread: string[]) {
  const native = bridge();
  if (native) {
    await native.invoke("sync_notifications", { unread });
    return;
  }
  if (!("Notification" in window) || Notification.permission !== "granted")
    return;
  const registration = await navigator.serviceWorker?.getRegistration();
  const notifications = await registration?.getNotifications();
  const tags = new Set(unread.map((id) => "ax-room-" + id));
  for (const n of notifications ?? [])
    if (n.tag.startsWith("ax-room-") && !tags.has(n.tag)) n.close();
}
