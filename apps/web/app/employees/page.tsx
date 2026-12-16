"use client";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  EmployeeQuery,
  EmployeeRow,
} from "@/packages/contracts/employees";
import type { GridSort } from "@/packages/grid/DataGrid";
import { EmployeeDetail } from "./EmployeeDetail";
import type { EmployeeDetailData, ExportInfo } from "./EmployeeDetail";
import { EmployeeList } from "./EmployeeList";
import { EmployeeSearch } from "./EmployeeSearch";
import { defaultQuery, employeeColumns, type EmployeeMode } from "./columns";
import { jsonPost } from "./employee-http";
import "./employee-workspace.css";
import { useEmployeeBatchEdit } from "./useEmployeeBatchEdit";
import { useEmployeeDraft } from "./useEmployeeDraft";
import { useEmployeeSave } from "./useEmployeeSave";
import { clientUuid } from "../clientUuid";
import { DirtyDialog } from "@/packages/ui/DirtyDialog";
import { groupwareMenu, availableShortcuts } from "../home/navigation";
import { leaveWorkspace } from "../leaveWorkspace";
import {
  WorkspaceShell,
  ActionButton,
} from "@/packages/ui/workspace/Workspace";
import { useWorkspaceUser, scopeLabel } from "../useWorkspaceUser";

export default function EmployeesPage() {
  const { t } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  const [mode, setMode] = useState<EmployeeMode>("browse");
  const [draftFilter, setDraftFilter] = useState({
    employeeNo: "",
    name: "",
    orgId: "",
    status: "",
  });
  const [query, setQuery] = useState<EmployeeQuery>(defaultQuery);
  const [count, setCount] = useState(0);
  const [countCapped, setCountCapped] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const detailId = selectedIds.find((id) => !id.startsWith("new-"));
  const [detail, setDetail] = useState<EmployeeDetailData | null>(null);
  const currentDetail = detail?.id === detailId ? detail : null;
  const currentEmployee = currentDetail?.employee;
  const [fileBusy, setFileBusy] = useState(false);
  const [exportJob, setExportJob] = useState<ExportInfo | null>(null);
  const [exportPending, setExportPending] = useState<{
    format: "xlsx" | "pdf";
    selected: boolean;
  } | null>(null);
  const exportLock = useRef(false);
  const queryGeneration = useRef(0);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [detailRevision, setDetailRevision] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);

  const columns = useMemo(() => employeeColumns(me, mode), [me, mode]);
  const draft = useEmployeeDraft(me);
  const saving = useEmployeeSave({
    draft,
    columns,
    mode,
    setMode,
    draftFilter,
    setDraftFilter,
    setQuery,
    queryGeneration,
    setSelectedIds,
    setRefresh,
    setNotice,
    setError,
    setDetail,
    setExportJob,
  });
  const edit = useEmployeeBatchEdit({
    me,
    mode,
    query,
    refresh,
    columns,
    draft,
    saving,
    selectedIds,
    setSelectedIds,
    setLoading,
    setCount,
    setCountCapped,
    setError,
    setNotice,
  });
  const { busy, expiredText, requestAction } = saving;

  const loadRows = useCallback(
    async (startRow: number, endRow: number, sort: GridSort[]) => {
      const generation = queryGeneration.current;
      const { status, data } = await jsonPost<{
        rows: EmployeeRow[];
        cappedCount: number;
        countCapped: boolean;
        message?: string;
      }>("/api/employees/query", {
        ...query,
        offset: startRow,
        limit: Math.min(endRow - startRow, 100),
        sort: sort.slice(0, 2),
      });
      if (generation !== queryGeneration.current)
        throw new Error("query_replaced");
      if (status === 401) {
        window.location.assign("/login");
        throw new Error("로그인이 필요합니다");
      }
      if (status !== 200) {
        setError(data.message ?? "조회를 완료하지 못했습니다");
        throw new Error("query_failed");
      }
      setError("");
      setCount(data.cappedCount);
      setCountCapped(data.countCapped);
      return { rows: data.rows, total: data.cappedCount };
    },
    [query],
  );

  useEffect(() => {
    if (!detailId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    void Promise.all([
      fetch(`/api/employees/${detailId}`, { cache: "no-store" }).then(
        (response) => (response.ok ? response.json() : null),
      ),
      fetch(`/api/employees/${detailId}/files`, { cache: "no-store" }).then(
        (response) => (response.ok ? response.json() : { rows: [] }),
      ),
    ])
      .then(([row, data]) => {
        if (!cancelled) {
          setDetail({
            id: detailId,
            employee: row?.id === detailId ? row : null,
            files: data.rows ?? [],
          });
        }
      })
      .catch(() => {
        if (!cancelled) setDetail({ id: detailId, employee: null, files: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [detailId, refresh, detailRevision]);

  useEffect(() => {
    if (
      !exportJob ||
      ["SUCCEEDED", "FAILED", "DENIED"].includes(exportJob.status)
    )
      return;
    const timer = setInterval(() => {
      void fetch(`/api/exports/${exportJob.jobId}`, { cache: "no-store" })
        .then((response) => {
          if (!response.ok) throw new Error("status_failed");
          return response.json();
        })
        .then((data) => {
          setExportJob({
            ...data,
            jobId: exportJob.jobId,
            format: exportJob.format,
          });
        })
        .catch(() =>
          setError("출력 작업 상태를 확인하지 못했습니다. 다시 확인 중입니다."),
        );
    }, 2000);
    return () => clearInterval(timer);
  }, [exportJob]);

  async function exportData(format: "xlsx" | "pdf", selected = false) {
    if (
      exportLock.current ||
      exportJob?.status === "PENDING" ||
      exportJob?.status === "RUNNING"
    )
      return;
    exportLock.current = true;
    setExportPending({ format, selected });
    setError("");
    try {
      if (selected && selectedIds.some((id) => id.startsWith("new-")))
        throw new Error("저장된 사원만 선택 출력할 수 있습니다");
      const { status, data } = await jsonPost<{
        jobId: string;
        status: string;
        message?: string;
      }>("/api/exports", {
        requestId: clientUuid(),
        format,
        ...(selected ? { selectedIds } : { query }),
      });
      if (status !== 202)
        throw new Error(data.message ?? "출력 요청이 거부됐습니다");
      setExportJob({ jobId: data.jobId, status: data.status, format });
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "출력 요청에 실패했습니다",
      );
    } finally {
      exportLock.current = false;
      setExportPending(null);
    }
  }

  async function uploadFile() {
    const file = fileInput.current?.files?.[0];
    if (!file || !currentEmployee) return;
    setFileBusy(true);
    try {
      const body = new FormData();
      body.append("file", file);
      const response = await fetch(
        `/api/employees/${currentEmployee.id}/files`,
        {
          method: "POST",
          body,
        },
      );
      const data = await response.json();
      if (!response.ok) throw new Error(data.message ?? "업로드 실패");
      setNotice(
        data.state === "AVAILABLE"
          ? "가상 테스트 파일 검사 면제로 업로드했습니다."
          : "파일을 격리했습니다. 검사 전에는 다운로드할 수 없습니다.",
      );
      setRefresh((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "업로드 실패");
    } finally {
      setFileBusy(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  async function deleteFile(id: string) {
    try {
      const response = await fetch(`/api/files/${id}`, { method: "DELETE" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok)
        throw new Error(data.message ?? "첨부 삭제에 실패했습니다");
      setNotice("첨부 삭제를 접수했습니다.");
      setRefresh((value) => value + 1);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "첨부 삭제에 실패했습니다",
      );
    }
  }

  if (expiredText !== null)
    return (
      <main className="workspaceMain workReading">
        <p role="alert" ref={saving.expiredNotice} tabIndex={-1}>
          {t(
            "로그인 시간이 만료되었습니다. 입력한 내용을 복사한 뒤 다시 로그인하세요.",
          )}
        </p>
        <label>
          {t("저장하지 않은 변경")}
          <textarea readOnly value={expiredText} />
        </label>
        <ActionButton
          onClick={() => {
            saving.setExpiredText("");
            leaveWorkspace("/login");
          }}
        >
          {t("입력 버리고 로그인")}
        </ActionButton>
      </main>
    );
  if (authError)
    return (
      <main className="workspaceAuth">
        <p role="alert">{t(authError)}</p>
        <a href="/login">{t("로그인으로 이동")}</a>
      </main>
    );
  if (!me)
    return (
      <main className="workspaceAuth" role="status">
        {t("업무 권한을 확인하고 있습니다.")}
      </main>
    );

  if (!me.permissions.includes("emp.read"))
    return (
      <main className="workspaceAuth">
        <p role="alert">{t("사원을 조회할 권한이 없습니다.")}</p>
      </main>
    );
  const canEdit = me.permissions.includes("emp.update");
  const canExport = me.permissions.includes("emp.export");
  const exportBusy =
    Boolean(exportPending) ||
    exportJob?.status === "PENDING" ||
    exportJob?.status === "RUNNING";

  return (
    <WorkspaceShell
      menu={groupwareMenu(availableShortcuts(me.permissions, me), "/employees")}
      onNavigate={(href) =>
        void requestAction(href === "/employees" ? "browse" : { href })
      }
      onHome={() => void requestAction({ href: "/" })}
      onSignOut={() => void requestAction("logout")}
      scopeLabel={scopeLabel(me.dataScope)}
    >
      <section className="workspaceMain employeeWorkspace">
        <header className="workspaceHeader">
          <div className="employeePageTitle">
            <a
              href="/?system=hr"
              onClick={(e) => {
                if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                void requestAction({ href: "/?system=hr" });
              }}
            >
              {t("HR 시스템")}
            </a>
            <h1>{t("사원관리")}</h1>
          </div>
        </header>
        <EmployeeSearch
          loading={loading}
          busy={busy}
          query={query}
          draftFilter={draftFilter}
          setDraftFilter={setDraftFilter}
          requestAction={requestAction}
        />
        <div className="employeeResults workspaceResultArea">
          <EmployeeList
            me={me}
            canEdit={canEdit}
            canExport={canExport}
            mode={mode}
            query={query}
            refresh={refresh}
            detailRevision={detailRevision}
            columns={columns}
            count={count}
            countCapped={countCapped}
            selectedIds={selectedIds}
            setSelectedIds={setSelectedIds}
            currentEmployee={currentEmployee}
            exportPending={exportPending}
            exportBusy={exportBusy}
            exportData={exportData}
            loading={loading}
            setLoading={setLoading}
            error={error}
            setError={setError}
            notice={notice}
            setNotice={setNotice}
            loadRows={loadRows}
            draft={draft}
            saving={saving}
            edit={edit}
          />
          <EmployeeDetail
            me={me}
            canEdit={canEdit}
            canExport={canExport}
            mode={mode}
            busy={busy}
            query={query}
            selectedIds={selectedIds}
            setSelectedIds={setSelectedIds}
            detailId={detailId}
            currentDetail={currentDetail}
            setDetail={setDetail}
            setDetailRevision={setDetailRevision}
            setRefresh={setRefresh}
            setNotice={setNotice}
            requestAction={requestAction}
            fileInput={fileInput}
            fileBusy={fileBusy}
            uploadFile={uploadFile}
            deleteFile={deleteFile}
            exportJob={exportJob}
            exportPending={exportPending}
            exportBusy={exportBusy}
            exportData={exportData}
          />
        </div>
      </section>
      <DirtyDialog count={draft.changes.length} {...saving.leaveDialog} />
    </WorkspaceShell>
  );
}
