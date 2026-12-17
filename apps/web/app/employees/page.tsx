"use client";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";

import { useCallback, useMemo, useRef, useState } from "react";
import type {
  EmployeeQuery,
  EmployeeRow,
} from "@/packages/contracts/employees";
import type { GridSort } from "@/packages/grid/DataGrid";
import { EmployeeDetail } from "./EmployeeDetail";
import { useEmployeeDetail } from "./useEmployeeDetail";
import { useEmployeeExport } from "./useEmployeeExport";
import { EmployeeList } from "./EmployeeList";
import { EmployeeSearch } from "./EmployeeSearch";
import { defaultQuery, employeeColumns, type EmployeeMode } from "./columns";
import { jsonPost } from "./employee-http";
import "./employee-workspace.css";
import { useEmployeeBatchEdit } from "./useEmployeeBatchEdit";
import { useEmployeeDraft } from "./useEmployeeDraft";
import { useEmployeeSave } from "./useEmployeeSave";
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
  const queryGeneration = useRef(0);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const {
    currentDetail,
    setDetail,
    detailRevision,
    setDetailRevision,
    fileInput,
    fileBusy,
    uploadFile,
    deleteFile,
  } = useEmployeeDetail(detailId, refresh, setNotice, setError);
  const { exportJob, setExportJob, exportPending, exportBusy, exportData } =
    useEmployeeExport(query, selectedIds, setError);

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
      <section className="workspaceMain workspaceLedger employeeWorkspace">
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
            currentEmployee={currentDetail?.employee}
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
