import { useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  ActionButton,
  TextField,
  WorkspaceShell,
} from "@/packages/ui/workspace/Workspace";
import { ConfirmDialog } from "@/packages/ui/ConfirmDialog";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { useWorkspaceUser, scopeLabel } from "../../web/app/useWorkspaceUser";
import { availableShortcuts, groupwareMenu } from "../../web/app/navigation";
import { useDiscardGuard } from "../../web/app/useDiscardGuard";
import { clientUuid } from "../../web/app/clientUuid";
import { useRemote, RequestFailure } from "@/packages/ui/request";
import {
  chatUrl,
  command,
  useChat,
  type Person,
  type Conversation,
} from "./live";
import { RoomView, type OmitCommand } from "./Room";
import { PeoplePicker } from "./PeoplePicker";
import { nativeAlerts } from "./alerts";
import "./chat.css";

export default function Chat() {
  const { me, authError } = useWorkspaceUser();
  const { t } = useLanguage();
  const { rooms, error: networkError, reload } = useChat();
  const [params, setParams] = useSearchParams();
  const id = params.get("room");
  const [activeForm, setForm] = useState<
    "create" | { roomId: string; exclude: string[] } | null
  >(null);
  // 뒤로/앞으로 이동해도 초대 대상은 양식을 연 방으로 고정한다.
  const form =
    activeForm === "create" || activeForm?.roomId === id ? activeForm : null;
  const [title, setTitle] = useState(""),
    [selected, setSelected] = useState<Person[]>([]),
    [history, setHistory] = useState<"all" | "sinceInvite">("sinceInvite");
  const [drafts, setDrafts] = useState<Record<string, string>>({}),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [policy, setPolicy] = useState(false),
    [confirming, setConfirming] = useState(false);
  const canManage = !!me?.permissions.includes("chat.retention.manage");
  const settings = useRemote<{ version: number; days: 0 | 30 }>(
    canManage && policy ? chatUrl("retention") : null,
  );
  const attempt = useRef(new Map<string, string>()),
    locked = useRef(false);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  const guard = useDiscardGuard(
    Object.values(drafts).some((v) => !!v.trim()),
    busy,
    messageInput,
  );
  async function submit(cmd: OmitCommand) {
    if (locked.current || guard.leaving) return;
    locked.current = true;
    setBusy(true);
    setError("");
    const key = JSON.stringify(cmd);
    const requestId = attempt.current.get(key) ?? clientUuid();
    attempt.current.set(key, requestId);
    try {
      const result = await command({ ...cmd, requestId }, guard.unauthorized);
      attempt.current.delete(key);
      return result;
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof RequestFailure && e.status === 409) {
        settings.reload();
        reload();
        attempt.current.delete(key);
      }
    } finally {
      setBusy(false);
      locked.current = false;
    }
  }
  function openRoom(roomId: string | null) {
    setParams(roomId ? { room: roomId } : {});
    setForm(null);
    setError("");
  }
  function start(room?: Conversation) {
    setForm(
      room
        ? { roomId: room.id, exclude: room.people.map((p) => p.id) }
        : "create",
    );
    setTitle("");
    setSelected([]);
    setHistory("sinceInvite");
    setError("");
  }
  async function save() {
    if (!form) return;
    const employeeIds = selected.map((p) => p.id);
    const result =
      form === "create"
        ? await submit({ action: "create", employeeIds, title })
        : await submit({
            action: "invite",
            employeeIds,
            roomId: form.roomId,
            history,
          });
    if (result?.roomId) {
      openRoom(result.roomId);
      reload();
    }
  }
  async function saveRetention(days: 0 | 30) {
    setConfirming(false);
    if (
      settings.data &&
      (await submit({
        action: "retention",
        version: settings.data.version,
        days,
      }))
    )
      settings.reload();
  }
  async function enableAlerts() {
    try {
      if (
        !("Notification" in window) ||
        (await Notification.requestPermission()) !== "granted"
      )
        setError("알림을 받으려면 이 앱의 알림 권한을 허용하세요.");
    } catch {
      setError("이 환경에서는 시스템 알림을 사용할 수 없습니다.");
    }
  }
  if (!me)
    return (
      <main className="workspaceAuth">
        <p role={authError ? "alert" : "status"}>
          {t(authError || "권한을 확인하고 있습니다.")}
        </p>
      </main>
    );
  return (
    <WorkspaceShell
      currentLabel="채팅"
      scopeLabel={scopeLabel(me.dataScope)}
      menu={groupwareMenu(availableShortcuts(me.permissions, me), "/chat")}
      onNavigate={guard.navigate}
      onSignOut={guard.signOut}
    >
      <section className="workspaceMain chatWorkspace">
        <header className="workspaceHeader">
          <h1>{t("채팅")}</h1>
        </header>
        {!me.permissions.includes("chat.use") ? (
          <p role="alert">{t("이 업무에 접근할 권한이 없습니다.")}</p>
        ) : (
          <>
            {guard.error && <p role="alert">{t(guard.error)}</p>}
            {error && <p role="alert">{t(error)}</p>}
            {networkError && (
              <p role="status">
                {t(networkError)}{" "}
                <ActionButton onClick={reload}>{t("다시 시도")}</ActionButton>
              </p>
            )}
            <div className="chatLayout" data-room={!!id || !!form}>
              <aside className="chatRooms">
                <h2>{t("대화방")}</h2>
                <ActionButton primary onClick={() => start()}>
                  {t("새 대화방")}
                </ActionButton>
                <ul>
                  {rooms.map((r) => (
                    <li key={r.id}>
                      <button
                        type="button"
                        aria-current={r.id === id ? "page" : undefined}
                        onClick={() => openRoom(r.id)}
                      >
                        {r.title} {r.unread > 0 && <strong>{r.unread}</strong>}
                      </button>
                    </li>
                  ))}
                </ul>
                {rooms.length === 0 && (
                  <p>{t("참여 중인 대화방이 없습니다.")}</p>
                )}
                {!nativeAlerts() &&
                  "Notification" in window &&
                  Notification.permission !== "granted" && (
                    <ActionButton onClick={() => void enableAlerts()}>
                      {t("시스템 알림 허용")}
                    </ActionButton>
                  )}
                {canManage && (
                  <ActionButton
                    onClick={() => setPolicy(!policy)}
                    aria-expanded={policy}
                  >
                    {t("채팅 보관 설정")}
                  </ActionButton>
                )}
                {policy && settings.data && (
                  <label className="workField">
                    {t("대화 보관 기간")}{" "}
                    <select
                      value={confirming ? 30 : settings.data.days}
                      disabled={busy}
                      onChange={(e) => {
                        if (e.target.value === "30") setConfirming(true);
                        else void saveRetention(0);
                      }}
                    >
                      <option value={0}>{t("무기한")}</option>
                      <option value={30}>{t("30일")}</option>
                    </select>
                  </label>
                )}
                <ConfirmDialog
                  open={confirming}
                  title="30일 이전 대화가 삭제됩니다. 보관 기간을 변경할까요?"
                  onConfirm={() => void saveRetention(30)}
                  onCancel={() => setConfirming(false)}
                />
                {policy && settings.error && (
                  <p role="alert">{t(settings.error)}</p>
                )}
              </aside>
              <section className="chatDetail">
                {(form || id) && (
                  <ActionButton
                    className="chatBack"
                    onClick={() => openRoom(null)}
                  >
                    {t("대화방 목록")}
                  </ActionButton>
                )}
                {form ? (
                  <>
                    <h2>{t(form === "create" ? "새 대화방" : "직원 초대")}</h2>
                    {form === "create" && (
                      <TextField
                        label="대화방 이름"
                        value={title}
                        maxLength={80}
                        onChange={(e) => setTitle(e.target.value)}
                      />
                    )}
                    <PeoplePicker
                      selected={selected}
                      onChange={setSelected}
                      exclude={form === "create" ? [] : form.exclude}
                    />
                    {form !== "create" && (
                      <label className="workField">
                        {t("대화 공개 범위")}{" "}
                        <select
                          value={history}
                          onChange={(e) =>
                            setHistory(e.target.value as typeof history)
                          }
                        >
                          <option value="sinceInvite">
                            {t("초대 이후만")}
                          </option>
                          <option value="all">{t("이전 대화도 공유")}</option>
                        </select>
                      </label>
                    )}
                    <ActionButton
                      primary
                      disabled={
                        busy ||
                        !selected.length ||
                        (form === "create" && !title.trim())
                      }
                      onClick={() => void save()}
                    >
                      {t(form === "create" ? "대화방 만들기" : "초대")}
                    </ActionButton>
                    <ActionButton onClick={() => setForm(null)}>
                      {t("취소")}
                    </ActionButton>
                  </>
                ) : id ? (
                  <RoomView
                    key={id}
                    id={id}
                    input={messageInput}
                    summary={rooms.find((r) => r.id === id)}
                    busy={busy || guard.leaving}
                    submit={submit}
                    onInvite={start}
                    draft={drafts[id] ?? ""}
                    onDraft={(value) =>
                      setDrafts((d) => ({ ...d, [id]: value }))
                    }
                  />
                ) : (
                  <p>{t("대화방을 선택하세요.")}</p>
                )}
              </section>
            </div>
          </>
        )}
        {guard.dialog}
      </section>
    </WorkspaceShell>
  );
}
