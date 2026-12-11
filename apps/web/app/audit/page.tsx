"use client";
import { useLanguage } from "../../../../packages/ui/i18n/LanguageProvider";

import { useCallback, useEffect, useState } from "react";
import {
  ActionButton,
  GridPanel,
  GridLayout,
  WorkspaceShell,
} from "@/packages/ui/workspace/Workspace";
import { signOutWorkspace } from "../leaveWorkspace";
import { availableShortcuts, groupwareMenu } from "../home/navigation";
import { scopeLabel, useWorkspaceUser } from "../useWorkspaceUser";
import "./audit.css";

interface AuditEvent {
  id: string;
  actorId: string | null;
  occurredAt: string;
  action: string;
  outcome: string;
  source: string;
  changedFields: string[] | null;
}

type AuditState = "loading" | "loaded" | "forbidden" | "error";

export default function AuditPage() {
  const { me, authError } = useWorkspaceUser();
  const canRead = me?.permissions.includes("audit.read");
  const { t, dateFormat } = useLanguage();
  const [rows, setRows] = useState<AuditEvent[]>([]);
  const [auditState, setState] = useState<AuditState>("loading");
  const state = authError
    ? "authError"
    : me && !canRead
      ? "forbidden"
      : auditState;

  const loadAudit = useCallback(async (signal?: AbortSignal) => {
    setState("loading");
    try {
      const response = await fetch("/api/audit?limit=100", {
        signal,
        cache: "no-store",
      });
      if (response.status === 401) {
        window.location.replace("/login");
        return;
      }
      if (response.status === 403) {
        setRows([]);
        setState("forbidden");
        return;
      }
      if (!response.ok) throw new Error("audit_request_failed");
      const result = (await response.json()) as { rows: AuditEvent[] };
      setRows(result.rows.slice(0, 100));
      setState("loaded");
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      setRows([]);
      setState("error");
    }
  }, []);

  useEffect(() => {
    if (!canRead) return;
    const controller = new AbortController();
    void loadAudit(controller.signal);
    return () => controller.abort();
  }, [canRead, loadAudit]);

  return (
    <WorkspaceShell
      menu={
        me
          ? groupwareMenu(availableShortcuts(me.permissions, me), "/audit")
          : []
      }
      scopeLabel={
        me
          ? scopeLabel(me.dataScope)
          : authError
            ? "제한"
            : "권한을 확인하고 있습니다."
      }
      onSignOut={signOutWorkspace}
    >
      <section className="workspaceMain">
        <header className="workspaceHeader">
          <div>
            <h1>{t("감사 기록")}</h1>
            {canRead && (
              <p className="resultCount">
                {t("최근 기록 최대 100건을 표시합니다.")}
              </p>
            )}
          </div>
          {canRead && (
            <ActionButton
              onClick={() => void loadAudit()}
              pending={state === "loading"}
              pendingLabel={t("불러오는 중...")}
            >
              {t("새로고침")}
            </ActionButton>
          )}
        </header>
        <GridLayout fitViewport>
          <GridPanel title="감사 기록 목록">
            <div aria-busy={state === "loading"}>
              {state === "authError" && (
                <p className="auditMessage" role="alert">
                  {t(authError)}
                </p>
              )}
              {state === "loading" && (
                <p className="auditMessage" role="status">
                  {t("감사 기록을 불러오고 있습니다.")}
                </p>
              )}
              {state === "forbidden" && (
                <p className="auditMessage" role="status">
                  {t("감사 기록을 조회할 권한이 없습니다.")}
                </p>
              )}
              {state === "error" && (
                <div className="auditMessage" role="alert">
                  <p>{t("감사 기록을 불러오지 못했습니다.")}</p>
                  <ActionButton onClick={() => void loadAudit()}>
                    {t("다시 조회")}
                  </ActionButton>
                </div>
              )}
              {state === "loaded" && rows.length === 0 && (
                <p className="auditMessage" role="status">
                  {t("표시할 감사 기록이 없습니다.")}
                </p>
              )}
              {state === "loaded" && rows.length > 0 && (
                <div
                  className="auditTableScroll"
                  role="region"
                  aria-label={t("감사 기록 표, 가로 스크롤 가능")}
                  tabIndex={0}
                >
                  <table className="auditTable">
                    <caption className="auditVisuallyHidden">
                      {t("최근 감사 기록 최대 100건")}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">{t("발생 시각")}</th>
                        <th scope="col">{t("작업")}</th>
                        <th scope="col">{t("결과")}</th>
                        <th scope="col">{t("변경 항목")}</th>
                        <th scope="col">{t("처리 주체")}</th>
                        <th scope="col">{t("출처")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => (
                        <tr key={row.id}>
                          <td>
                            <time dateTime={row.occurredAt}>
                              {dateFormat.format(new Date(row.occurredAt))}
                            </time>
                          </td>
                          <td>{row.action}</td>
                          <td>{row.outcome}</td>
                          <td>{row.changedFields?.join(", ") || t("없음")}</td>
                          <td>{row.actorId ?? t("시스템")}</td>
                          <td>{row.source}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </GridPanel>
        </GridLayout>
      </section>
    </WorkspaceShell>
  );
}
