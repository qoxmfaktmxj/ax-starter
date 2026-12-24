"use client";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";

import { useRef, useState, type ReactNode } from "react";
import type { Permission } from "@/packages/core/authz";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { UserShell } from "./UserShell";
import { useWorkspaceUser } from "./useWorkspaceUser";
import { leaveWorkspace, signOutWorkspace } from "./leaveWorkspace";
import {
  NavigationGuard,
  useDraftGuard,
  useSessionExpiry,
} from "./NavigationGuard";
import { clientUuid } from "./clientUuid";
import { postJson } from "@/packages/ui/request";
import "@/packages/ui/workspace/panels.css";
import "@/packages/ui/workspace/page.css";
export function PageShell({
  title,
  currentHref,
  permission,
  children,
}: {
  title: string;
  currentHref: string;
  permission: Permission;
  children: ReactNode;
}) {
  const { t } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  if (!me || authError || !me.permissions.includes(permission))
    return (
      <main className="workspaceAuth">
        <p role={me || authError ? "alert" : "status"}>
          {t(authError) ||
            (me
              ? t("이 업무에 접근할 권한이 없습니다.")
              : t("권한을 확인하고 있습니다."))}
        </p>
        <a href="/">{t("홈으로")}</a>
      </main>
    );
  return (
    <NavigationGuard>
      {(request, lastField, notice, onUncertainExpired) => (
        <UserShell
          me={me}
          currentHref={currentHref}
          onNavigate={(href) => request(() => leaveWorkspace(href))}
          onSignOut={() => request(() => signOutWorkspace(onUncertainExpired))}
        >
          <section
            className="workspaceMain inboxWorkspace purchaseWorkspace"
            onInputCapture={(e) => {
              if (e.target instanceof HTMLElement) lastField.current = e.target;
            }}
          >
            <header className="workspaceHeader">
              <h1>{t(title)}</h1>
            </header>
            {notice}
            {children}
          </section>
        </UserShell>
      )}
    </NavigationGuard>
  );
}
export function FetchState({
  error,
  reload,
}: {
  error?: string;
  reload: () => void;
}) {
  const { t } = useLanguage();
  return error ? (
    <div role="alert" className="inboxError">
      {t(error)} <ActionButton onClick={reload}>{t("다시 조회")}</ActionButton>
    </div>
  ) : (
    <p role="status">{t("불러오는 중입니다.")}</p>
  );
}
export function useMutation() {
  const unauthorized = useSessionExpiry();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const running = useRef(false),
    last = useRef({ payload: "", id: "" });
  async function run<T>(fn: () => Promise<T>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      return await fn();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "결과를 확인하지 못했습니다. 다시 시도하세요.",
      );
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  async function send<T>(url: string, data: object) {
    const payload = JSON.stringify([url, data]);
    if (last.current.payload !== payload)
      last.current = { payload, id: clientUuid() };
    const result = await postJson<T>(
      url,
      {
        ...data,
        requestId: last.current.id,
      },
      unauthorized,
    );
    last.current = { payload: "", id: "" };
    return result;
  }
  return { run, send, busy, error, setError };
}
/** 저장하지 않은 폼 값. 이동 전 확인과 세션 만료 때 복사할 내용으로 쓴다. */
export function useDraft() {
  const mutation = useMutation();
  const [draft, setDraft] = useState("");
  useDraftGuard({
    dirty: Boolean(draft),
    busy: mutation.busy,
    recovery: draft,
  });
  const capture = (form: HTMLFormElement) =>
    setDraft(JSON.stringify(Object.fromEntries(new FormData(form))));
  return { mutation, capture, clear: () => setDraft("") };
}
