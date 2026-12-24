import { useEffect, useRef, useState, type RefObject } from "react";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { requestJson, RequestFailure } from "@/packages/ui/request";
import {
  chatUrl,
  roomInView,
  useChat,
  type Conversation,
  type EventData,
  type Message,
  type Room as Summary,
} from "./live";
import type { ChatCommand } from "@/packages/contracts/chat";

export type Submit = (
  input: OmitCommand,
) => Promise<{ roomId?: string; seq?: number; version?: number } | undefined>;
type WithoutId<T> = T extends unknown ? Omit<T, "requestId"> : never;
export type OmitCommand = WithoutId<ChatCommand>;
function merge(a: Message[], b: Message[]) {
  return Array.from(new Map([...a, ...b].map((m) => [m.seq, m])).values()).sort(
    (x, y) => x.seq - y.seq,
  );
}
export function RoomView({
  id,
  input,
  summary,
  draft,
  onDraft,
  onInvite,
  submit,
  busy,
}: {
  id: string;
  input: RefObject<HTMLTextAreaElement | null>;
  summary?: Summary;
  draft: string;
  onDraft: (s: string) => void;
  onInvite: (data: Conversation) => void;
  submit: Submit;
  busy: boolean;
}) {
  const { t, dateFormat } = useLanguage();
  const { signal, connected, employeeId } = useChat();
  const recovery = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(recovery.current), []);
  const [data, setData] = useState<Conversation | null>(null),
    [error, setError] = useState(""),
    [older, setOlder] = useState(false),
    [reload, setReload] = useState(0);
  const [people, setPeople] = useState(false);
  const log = useRef<HTMLDivElement>(null),
    atEnd = useRef(true);
  const latest = useRef(0),
    marked = useRef(0);
  const latestSeq = data?.messages.at(-1)?.seq ?? 0;
  useEffect(() => {
    const controller = new AbortController();
    let serial = 0;
    let waiting: Message[] | null = null;
    async function refresh() {
      const ticket = ++serial;
      waiting = [];
      try {
        const snapshot = await requestJson<Conversation>(
          chatUrl("room", { roomId: id }),
          { signal: controller.signal },
        );
        if (controller.signal.aborted || ticket !== serial) return;
        snapshot.messages = merge(snapshot.messages, waiting ?? []);
        waiting = null;
        latest.current = snapshot.messages.at(-1)?.seq ?? 0;
        setData(snapshot);
        setError("");
      } catch (e) {
        if (!controller.signal.aborted && ticket === serial) {
          waiting = null;
          setError((e as Error).message);
          if (e instanceof RequestFailure && [401, 403, 404].includes(e.status))
            setData(null);
        }
      }
    }
    function event(e: Event) {
      const ev = (e as CustomEvent<EventData>).detail;
      if (ev.type === "denied") {
        ++serial;
        setData(null);
        setError("업무 계정에 접근할 수 없습니다.");
        return;
      }
      if (
        ev.type === "ready" ||
        ev.type === "sync" ||
        (ev.type === "room" && ev.roomId === id)
      ) {
        void refresh();
        return;
      }
      if (ev.type !== "message" || ev.roomId !== id || !ev.message) return;
      const msg = ev.message;
      if (waiting) {
        waiting.push(msg);
        return;
      }
      if (msg.seq <= latest.current) return;
      if (msg.seq !== latest.current + 1) {
        void refresh();
        return;
      }
      latest.current = msg.seq;
      setData((prev) =>
        prev ? { ...prev, messages: [...prev.messages, msg] } : prev,
      );
    }
    signal.addEventListener("chat", event);
    void refresh();
    return () => {
      controller.abort();
      signal.removeEventListener("chat", event);
    };
  }, [signal, id, reload]);
  useEffect(() => {
    if (atEnd.current && log.current)
      log.current.scrollTop = log.current.scrollHeight;
    function mark() {
      if (!atEnd.current || !roomInView(id) || latestSeq <= marked.current)
        return;
      const previous = marked.current;
      marked.current = latestSeq;
      void requestJson("/api/chat", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomId: id, through: latestSeq }),
      }).catch(() => {
        if (marked.current === latestSeq) marked.current = previous;
      });
    }
    const el = log.current;
    function scroll() {
      if (el) {
        atEnd.current = el.scrollHeight - el.clientHeight - el.scrollTop < 32;
        mark();
      }
    }
    mark();
    window.addEventListener("focus", mark);
    document.addEventListener("visibilitychange", mark);
    el?.addEventListener("scroll", scroll);
    return () => {
      window.removeEventListener("focus", mark);
      document.removeEventListener("visibilitychange", mark);
      el?.removeEventListener("scroll", scroll);
    };
  }, [id, latestSeq]);
  async function previous() {
    if (!data?.hasOlder || older) return;
    setOlder(true);
    const el = log.current,
      height = el?.scrollHeight ?? 0,
      top = el?.scrollTop ?? 0;
    try {
      const result = await requestJson<Conversation>(
        chatUrl("room", { roomId: id, before: String(data.messages[0].seq) }),
      );
      atEnd.current = false;
      setData((old) =>
        old
          ? {
              ...old,
              messages: merge(result.messages, old.messages),
              hasOlder: result.hasOlder,
            }
          : old,
      );
      requestAnimationFrame(() => {
        if (el) el.scrollTop = top + el.scrollHeight - height;
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setOlder(false);
    }
  }
  async function send() {
    if (!draft.trim() || busy) return;
    const result = await submit({ action: "send", roomId: id, body: draft });
    if (result) {
      onDraft("");
      atEnd.current = true;
      const sent = result.seq;
      if (!connected) setReload((n) => n + 1);
      else if (sent && latest.current < sent) {
        clearTimeout(recovery.current);
        recovery.current = setTimeout(() => {
          if (latest.current < sent) setReload((n) => n + 1);
        }, 1500);
      }
    }
  }
  const mention = draft.match(/(?:^|\s)@([^@\s\[\]]*)$/u);
  const choices = mention
    ? data?.people
        .filter(
          (p) =>
            p.mentionable &&
            (p.name.includes(mention[1]) ||
              p.employeeNo.toLowerCase().includes(mention[1].toLowerCase())),
        )
        .slice(0, 8)
    : [];
  function pick(p: { name: string; employeeNo: string }) {
    if (mention) {
      onDraft(
        draft.slice(0, draft.lastIndexOf("@")) +
          "@" +
          p.name +
          "[" +
          p.employeeNo +
          "] ",
      );
      input.current?.focus();
    }
  }
  return (
    <>
      {error && (
        <p role="alert">
          {t(error)}{" "}
          <ActionButton onClick={() => setReload((n) => n + 1)}>
            {t("다시 시도")}
          </ActionButton>
        </p>
      )}
      {!data ? (
        !error && <p role="status">{t("불러오는 중")}</p>
      ) : (
        <>
          <header className="chatRoomTitle">
            <h2>{data.title}</h2>
            <ActionButton
              onClick={() => setPeople((v) => !v)}
              aria-expanded={people}
            >
              {t("참여자")} ({data.people.length})
            </ActionButton>
            <ActionButton onClick={() => onInvite(data)}>
              {t("직원 초대")}
            </ActionButton>
          </header>
          {people && (
            <ul>
              {data.people.map((p) => (
                <li key={p.id}>
                  {p.name} ({p.employeeNo})
                </li>
              ))}
            </ul>
          )}
          {summary && (
            <label>
              {t("방 알림")}{" "}
              <select
                disabled={busy}
                value={summary.notificationMode}
                onChange={(e) =>
                  void submit({
                    action: "notifications",
                    roomId: id,
                    version: summary.notificationVersion,
                    mode: e.target.value as Summary["notificationMode"],
                  })
                }
              >
                {(
                  [
                    ["all", "전체 알림"],
                    ["mentions", "멘션만"],
                    ["off", "알림 끄기"],
                  ] as const
                ).map(([val, label]) => (
                  <option key={val} value={val}>
                    {t(label)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div
            data-room-id={id}
            className="chatHistory"
            ref={log}
            role="log"
            aria-label={t("대화 내용")}
            aria-live="polite"
            tabIndex={0}
          >
            {data.hasOlder && (
              <ActionButton disabled={older} onClick={() => void previous()}>
                {t("이전 대화")}
              </ActionButton>
            )}
            {data.messages.length === 0 && <p>{t("아직 대화가 없습니다.")}</p>}
            {data.messages.map((m) => (
              <article key={m.seq} data-own={m.senderId === employeeId}>
                <strong>{m.sender}</strong>{" "}
                <time dateTime={m.sentAt}>
                  {dateFormat.format(new Date(m.sentAt))}
                </time>
                <p>{m.body}</p>
              </article>
            ))}
          </div>
          <label className="chatCompose">
            {t("메시지")}
            <textarea
              ref={input}
              maxLength={4000}
              value={draft}
              disabled={busy}
              onChange={(e) => onDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Enter" && e.ctrlKey) {
                  e.preventDefault();
                  void send();
                } else if (e.key === "Enter" && choices?.length) {
                  e.preventDefault();
                  pick(choices[0]);
                }
              }}
            />
          </label>
          {!!choices?.length && (
            <ul className="chatPeople" aria-label={t("멘션 후보")}>
              {choices.map((p) => (
                <li key={p.id}>
                  <ActionButton disabled={busy} onClick={() => pick(p)}>
                    {p.name} ({p.employeeNo})
                  </ActionButton>
                </li>
              ))}
            </ul>
          )}
          <ActionButton
            primary
            disabled={busy || !draft.trim()}
            onClick={() => void send()}
          >
            {t("보내기")}
          </ActionButton>
        </>
      )}
    </>
  );
}
