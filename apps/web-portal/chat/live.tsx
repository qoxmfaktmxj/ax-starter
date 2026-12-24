import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { ChatCommand } from "@/packages/contracts/chat";
import { requestJson, RequestFailure } from "@/packages/ui/request";
import { showAlert, syncAlerts } from "./alerts";
import { ChatUnread } from "@/packages/ui/workspace/ChatUnread";

export type Room = {
  id: string;
  title: string;
  unread: number;
  notificationMode: "all" | "mentions" | "off";
  notificationVersion: number;
};
export type Person = {
  id: string;
  name: string;
  employeeNo: string;
  organization?: string;
  mentionable?: boolean;
};
export type Message = {
  seq: number;
  senderId: string;
  sender: string;
  body: string;
  sentAt: string;
};
export type Conversation = {
  id: string;
  title: string;
  people: Person[];
  messages: Message[];
  hasOlder: boolean;
};
export type EventData = {
  type: "ready" | "sync" | "room" | "rooms" | "message" | "denied";
  roomId?: string;
  room?: Room;
  message?: Message;
  notify?: boolean;
};
const Live = createContext<{
  rooms: Room[];
  employeeId: string | null;
  signal: EventTarget;
  connected: boolean;
  error: string;
  reload: () => void;
} | null>(null);
export const chatUrl = (view: string, params: Record<string, string> = {}) =>
  "/api/chat?" + new URLSearchParams({ view, ...params });
export function useChat() {
  const context = useContext(Live);
  if (!context) throw Error("채팅 세션이 필요합니다.");
  return context;
}
export async function command(input: ChatCommand, onUnauthorized?: () => void) {
  return requestJson<{ roomId?: string; seq?: number; version?: number }>(
    "/api/chat",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
    onUnauthorized,
  );
}
export function roomInView(id: string) {
  return (
    document.querySelector(".chatHistory")?.getAttribute("data-room-id") ===
      id &&
    location.pathname === "/chat" &&
    new URLSearchParams(location.search).get("room") === id &&
    document.visibilityState === "visible" &&
    document.hasFocus()
  );
}
export function ChatSession({ children }: { children: ReactNode }) {
  const [rooms, setRooms] = useState<Room[]>([]),
    [connected, setConnected] = useState(false),
    [error, setError] = useState(""),
    [retry, setRetry] = useState(0);
  const [employeeId, setEmployeeId] = useState<string | null>(null);
  const signal = useMemo(() => new EventTarget(), []);
  const [snapshotReady, setSnapshotReady] = useState(false);
  useEffect(() => {
    if (snapshotReady || location.pathname === "/login")
      void syncAlerts(rooms.filter((r) => r.unread > 0).map((r) => r.id)).catch(
        () => {},
      );
  }, [rooms, snapshotReady]);
  useEffect(() => {
    if (["/login", "/desktop-link"].includes(location.pathname)) return;
    const controller = new AbortController();
    let socket: WebSocket | undefined,
      timer: ReturnType<typeof setTimeout>,
      fallback: ReturnType<typeof setTimeout>,
      delay = 500,
      revision = 0;
    let updates: Map<string, Room> | null = null;
    const publish = (data: EventData) =>
      signal.dispatchEvent(new CustomEvent("chat", { detail: data }));
    function denied() {
      ++revision;
      updates = null;
      setSnapshotReady(true);
      setRooms([]);
      setEmployeeId(null);
      setConnected(false);
      publish({ type: "denied" });
    }
    async function refresh() {
      const ticket = ++revision;
      updates = new Map();
      try {
        const value = await requestJson<{ rooms: Room[]; employeeId: string }>(
          chatUrl("rooms"),
          { signal: controller.signal },
          () => {},
        );
        if (!controller.signal.aborted && ticket === revision) {
          setEmployeeId(value.employeeId);
          const newer = Array.from(updates?.values() ?? []).reverse();
          setRooms([
            ...newer,
            ...value.rooms.filter((r) => !updates?.has(r.id)),
          ]);
          updates = null;
          setSnapshotReady(true);
          setError("");
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setError((e as Error).message);
          if (e instanceof RequestFailure && [401, 403].includes(e.status))
            denied();
        }
      }
    }
    async function connect() {
      if (controller.signal.aborted) return;
      try {
        const me = await requestJson<{ permissions: string[] }>(
          "/api/me",
          { signal: controller.signal },
          () => {},
        );
        if (controller.signal.aborted) return;
        if (!me.permissions.includes("chat.use")) {
          denied();
          return;
        }
        const url = new URL("/api/chat/live", location.origin);
        url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        fallback = setTimeout(() => void refresh(), 1000);
        socket = new WebSocket(url);
        socket.onmessage = (e) => {
          if (controller.signal.aborted) return;
          const event: EventData = JSON.parse(e.data);
          if (
            event.type === "ready" ||
            event.type === "sync" ||
            (event.type === "rooms" && !event.room)
          ) {
            clearTimeout(fallback);
            delay = 500;
            setConnected(true);
            void refresh();
          } else if (event.room) {
            const room = event.room;
            updates?.set(room.id, room);
            setRooms((old) => [room, ...old.filter((r) => r.id !== room.id)]);
            if (
              event.type === "message" &&
              event.notify &&
              !roomInView(room.id)
            )
              void showAlert(
                room.id,
                room.title,
                event.message?.sender ?? "",
              ).catch(() => setError("시스템 알림을 표시하지 못했습니다."));
          }
          publish(event);
        };
        socket.onclose = (e) => {
          if (controller.signal.aborted) return;
          setConnected(false);
          if (e.code === 4401 || e.code === 4403) {
            denied();
            return;
          }
          schedule();
        };
      } catch (e) {
        if (
          !controller.signal.aborted &&
          !(e instanceof RequestFailure && [401, 403].includes(e.status))
        )
          schedule();
        else if (!controller.signal.aborted) denied();
      }
    }
    function schedule() {
      setError("채팅 연결을 복구하고 있습니다.");
      timer = setTimeout(() => void connect(), delay);
      delay = Math.min(15000, delay * 2);
    }
    void connect();
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(fallback);
      socket?.close();
    };
  }, [signal, retry]);
  return (
    <Live.Provider
      value={{
        rooms,
        employeeId,
        connected,
        error,
        signal,
        reload: () => setRetry((n) => n + 1),
      }}
    >
      <ChatUnread.Provider value={rooms.reduce((n, r) => n + r.unread, 0)}>
        {children}
      </ChatUnread.Provider>
    </Live.Provider>
  );
}
