"use client";
import { useState } from "react";
import { employeeStatusLabel } from "@/packages/contracts/employees";
import type {
  EmployeeQuery,
  EmployeeRow,
} from "@/packages/contracts/employees";
import {
  DataGrid,
  type GridColumn,
  type GridSort,
} from "@/packages/grid/DataGrid";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import {
  ExportActions,
  type OutputFormat,
} from "@/packages/ui/workspace/ExportActions";
import { Notice } from "@/packages/ui/workspace/Notice";
import {
  ActionButton,
  GridLayout,
  GridPanel,
} from "@/packages/ui/workspace/Workspace";
import { WorkspaceIcon } from "@/packages/ui/workspace/WorkspaceIcon";
import type { WorkspaceUser } from "../useWorkspaceUser";
import { organizations, type EmployeeMode } from "./columns";
import { EmployeeToolbar } from "./EmployeeToolbar";
import type { EmployeeBatchEdit } from "./useEmployeeBatchEdit";
import type { EmployeeDraft } from "./useEmployeeDraft";
import type { EmployeeSave } from "./useEmployeeSave";

/** 목록 머리(건수, 출력, 편집 전환), 일괄편집 도구 줄, 그리드, 요청 결과 문구. */
export function EmployeeList({
  me,
  canEdit,
  canExport,
  mode,
  query,
  refresh,
  detailRevision,
  columns,
  count,
  countCapped,
  selectedIds,
  setSelectedIds,
  currentEmployee,
  exportError,
  exportPending,
  exportBusy,
  exportData,
  loading,
  setLoading,
  error,
  setError,
  notice,
  setNotice,
  loadRows,
  draft,
  saving,
  edit,
}: {
  me: WorkspaceUser;
  canEdit: boolean;
  canExport: boolean;
  mode: EmployeeMode;
  query: EmployeeQuery;
  refresh: number;
  detailRevision: number;
  columns: GridColumn[];
  count: number;
  countCapped: boolean;
  selectedIds: string[];
  setSelectedIds: (ids: string[]) => void;
  currentEmployee: EmployeeRow | null | undefined;
  exportError: string;
  exportPending: { format: OutputFormat; selected: boolean } | null;
  exportBusy: boolean;
  exportData: (format: OutputFormat) => Promise<void>;
  loading: boolean;
  setLoading: (loading: boolean) => void;
  error: string;
  setError: (text: string) => void;
  notice: string;
  setNotice: (text: string) => void;
  loadRows: (
    startRow: number,
    endRow: number,
    sort: GridSort[],
  ) => Promise<{ rows: EmployeeRow[]; total: number }>;
  draft: EmployeeDraft;
  saving: EmployeeSave;
  edit: EmployeeBatchEdit;
}) {
  const { t } = useLanguage();
  const [editing, setEditing] = useState(false);
  const { draftRows, rowErrors, cellErrors } = draft;
  const loadError = mode === "batch-edit" && edit.loadError;
  const {
    busy,
    conflicts,
    focusTarget,
    commitEditingRef,
    readEditorRef,
    requestAction,
  } = saving;
  const { employeeNo, name, orgId, status } = query.filters;
  const appliedFilters = [
    employeeNo && `사번 ${employeeNo}`,
    name && `이름 ${name}`,
    organizations.find((org) => org.id === orgId)?.name,
    status && employeeStatusLabel(status),
  ].filter(Boolean);
  return (
    <div className="employeeList">
      <GridLayout>
        <GridPanel>
          <header
            className="employeeListHeader"
            id="employee-list"
            tabIndex={-1}
          >
            <h2>{t("사원 목록")}</h2>
            {!loadError && (
              <span className="resultCount">
                {t("전체")}{" "}
                {countCapped
                  ? t("10,000건 이상")
                  : formatMessage(t("{0}건"), [count])}
              </span>
            )}
            {selectedIds.length > 0 && (
              <span className="employeeSelection">
                {t("선택")} {selectedIds.length}
                {t("건")}
              </span>
            )}
            {currentEmployee && (
              <a className="employeeDetailJump" href="#employee-detail">
                {currentEmployee.name} ({currentEmployee.employeeNo}
                {t(") 상세 보기")}
              </a>
            )}
            <div className="workspaceActions">
              {canExport && (
                <ExportActions
                  onRequest={(format) => void exportData(format)}
                  disabled={busy || exportBusy}
                  pending={
                    !exportPending?.selected ? exportPending?.format : null
                  }
                />
              )}
              {canEdit && (
                <ActionButton
                  disabled={busy || loading}
                  className="modeAction"
                  onClick={() =>
                    requestAction(mode === "browse" ? "batch-edit" : "browse")
                  }
                >
                  <WorkspaceIcon name={mode === "browse" ? "edit" : "list"} />
                  {mode === "browse" ? t("일괄편집") : t("조회형")}
                </ActionButton>
              )}
            </div>
          </header>
          {appliedFilters.length > 0 && (
            <p className="employeeApplied">
              {t("적용한 조건:")} {appliedFilters.join(", ")}
            </p>
          )}
          {mode === "batch-edit" && (
            <EmployeeToolbar
              me={me}
              draft={draft}
              saving={saving}
              edit={edit}
              selectedCount={selectedIds.length}
              loading={loading}
              editing={editing}
            />
          )}
          {mode === "batch-edit" && !loadError && (
            <p className="workspaceGridGuide">
              {t(
                "셀을 드래그해 범위를 선택하세요. Ctrl+C로 복사하고 Ctrl+V로 붙여넣습니다. 선택 끝의 점을 드래그하면 자동으로 채웁니다.",
              )}
            </p>
          )}
          <div className="workspaceGridArea" aria-busy={loading}>
            {mode === "browse" ? (
              <DataGrid
                key={`browse-${JSON.stringify(query)}-${refresh}`}
                mode="browse"
                columns={columns}
                loadRows={loadRows}
                selectOnRowClick
                refreshRevision={detailRevision}
                pageSize={20}
                onQueryPendingChange={setLoading}
                onGridMessage={(message, isError) => {
                  if (isError) setError(message);
                  else setNotice(message);
                }}
                onSelectedIdsChange={setSelectedIds}
                loading={loading}
              />
            ) : loadError ? (
              <Notice tone="error">{t(loadError)}</Notice>
            ) : (
              <DataGrid
                mode="batch-edit"
                columns={columns}
                rows={draftRows}
                onCellChange={edit.editCell}
                onCellsChange={edit.applyCells}
                onUndo={() => edit.restoreDraft("undo")}
                onRedo={() => edit.restoreDraft("redo")}
                onGridMessage={(message, isError) => {
                  if (isError) setError(message);
                  else setNotice(message);
                }}
                onSelectedIdsChange={setSelectedIds}
                onEditingChanged={setEditing}
                commitEditingRef={commitEditingRef}
                readEditorRef={readEditorRef}
                focusTarget={focusTarget}
                cellErrors={cellErrors}
                loading={loading || busy}
              />
            )}
          </div>
          <div className="workspaceMessages" aria-live="polite">
            {loading && <p role="status">{t("행을 불러오고 있습니다.")}</p>}
            {error && (
              <p className="error" role="alert">
                {t(error)}
              </p>
            )}
            {exportError && <Notice tone="error">{t(exportError)}</Notice>}
            {conflicts.map((item) => (
              <p key={item.rowId}>
                {t("충돌 행")}{" "}
                {draftRows.find((row) => row.id === item.rowId)?.employeeNo ??
                  item.rowId}
                {t(": 현재 버전")} {item.currentVersion}
              </p>
            ))}
            {rowErrors.map((item, index) => (
              <p key={`${item.rowKey}:${item.field ?? ""}:${index}`}>
                {t("입력 오류")}{" "}
                {draftRows.find((row) => row.id === item.rowKey)?.employeeNo ??
                  item.rowKey}
                {item.field
                  ? ` ${item.field === "orgId" ? "조직" : (columns.find((column) => column.field === item.field)?.label ?? item.field)}`
                  : ""}
                : {item.message}
              </p>
            ))}
            {notice && (
              <p className="success" role="status">
                {t(notice)}
              </p>
            )}
            {mode === "batch-edit" &&
              !draftRows.length &&
              !loading &&
              !loadError && (
                <p>
                  {t(
                    "조회 조건에 맞는 사원이 없습니다. 조회 조건을 바꿔 주세요.",
                  )}
                </p>
              )}
          </div>
        </GridPanel>
      </GridLayout>
    </div>
  );
}
