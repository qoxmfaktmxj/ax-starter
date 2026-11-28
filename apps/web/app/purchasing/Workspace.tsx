"use client";
import { useLanguage } from "../../../../packages/ui/i18n/LanguageProvider";

import { useRef, useState, type ReactNode } from "react";
import type { Permission } from "@/packages/core/authz";
import {
  WorkspaceShell,
  ActionButton,
} from "@/packages/ui/workspace/Workspace";
import { scopeLabel, useWorkspaceUser } from "../useWorkspaceUser";
import { authClient } from "../../auth-client";
import { clientUuid } from "../clientUuid";
import { postJson } from "../approvals/client";
import "../my-requests/inbox.css";
import "./purchase.css";
export function PurchaseShell({
  title,
  permission,
  children,
}: {
  title: string;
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
  const entries: [Permission, string, string][] = [
    ["education.draft", "내 신청함", "/my-requests"],
    ["approval.decide", "내 결재함", "/approvals"],
    ["purchase.request", "구매요청", "/purchasing"],
    ["purchase.order.create", "발주 대기", "/purchase-orders"],
    ["purchase.order.create", "입고 장부", "/purchase-receipts"],
    ["approval.policy.manage", "결재선 관리", "/approval-policies"],
  ];
  return (
    <WorkspaceShell
      scopeLabel={scopeLabel(me.dataScope)}
      onHome={() => window.location.assign("/")}
      onSignOut={() =>
        void authClient.signOut().then(() => window.location.assign("/login"))
      }
      menu={entries
        .filter(([p]) => me.permissions.includes(p))
        .map(([, label, url]) => ({
          label,
          icon: "inbox",
          active: label === title,
          onSelect: () => window.location.assign(url),
        }))}
    >
      <section className="workspaceMain inboxWorkspace purchaseWorkspace">
        <header className="workspaceHeader">
          <h1>{t(title)}</h1>
        </header>
        {children}
      </section>
    </WorkspaceShell>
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
    const result = await postJson<T>(url, {
      ...data,
      requestId: last.current.id,
    });
    last.current = { payload: "", id: "" };
    return result;
  }
  return { run, send, busy, error, setError };
}
