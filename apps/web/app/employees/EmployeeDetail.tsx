"use client";
import {
  useEffect,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type {
  EmployeeQuery,
  EmployeeRow,
} from "@/packages/contracts/employees";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { EmployeeStatusBadge } from "@/packages/ui/workspace/EmployeeStatusBadge";
import {
  ExportActions,
  ExportResult,
  type OutputFormat,
} from "@/packages/ui/workspace/ExportActions";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { WorkspaceIcon } from "@/packages/ui/workspace/WorkspaceIcon";
import type { WorkspaceUser } from "../useWorkspaceUser";
import type { EmployeeMode } from "./columns";
import { EmployeeEditor } from "./EmployeeEditor";
import type { LeaveAction } from "./useEmployeeSave";

type FileInfo = {
  id: string;
  originalName: string;
  size: number;
  state: string;
  scanStatus: string;
};
export type EmployeeDetailData = {
  id: string;
  employee: EmployeeRow | null;
  files: FileInfo[];
};
export type ExportInfo = {
  jobId: string;
  status: string;
  format: OutputFormat;
  snapshotAt?: string | null;
  errorCode?: string | null;
};

/** 선택한 사원의 상세, 첨부, 출력 작업. 선택과 출력 작업이 모두 없으면 그리지 않는다. */
export function EmployeeDetail({
  me,
  canEdit,
  canExport,
  mode,
  busy,
  query,
  selectedIds,
  setSelectedIds,
  detailId,
  currentDetail,
  setDetail,
  setDetailRevision,
  setRefresh,
  setNotice,
  requestAction,
  fileInput,
  fileBusy,
  uploadFile,
  deleteFile,
  exportJob,
  exportPending,
  exportBusy,
  exportData,
}: {
  me: WorkspaceUser;
  canEdit: boolean;
  canExport: boolean;
  mode: EmployeeMode;
  busy: boolean;
  query: EmployeeQuery;
  selectedIds: string[];
  setSelectedIds: (ids: string[]) => void;
  detailId: string | undefined;
  currentDetail: EmployeeDetailData | null;
  setDetail: (detail: EmployeeDetailData | null) => void;
  setDetailRevision: Dispatch<SetStateAction<number>>;
  setRefresh: Dispatch<SetStateAction<number>>;
  setNotice: (text: string) => void;
  requestAction: (action: LeaveAction) => Promise<void>;
  fileInput: RefObject<HTMLInputElement | null>;
  fileBusy: boolean;
  uploadFile: () => Promise<void>;
  deleteFile: (id: string) => Promise<void>;
  exportJob: ExportInfo | null;
  exportPending: { format: OutputFormat; selected: boolean } | null;
  exportBusy: boolean;
  exportData: (format: OutputFormat, selected?: boolean) => Promise<void>;
}) {
  const { t } = useLanguage();
  const currentEmployee = currentDetail?.employee;
  const [savedDetailId, setSavedDetailId] = useState<string | null>(null);
  useEffect(() => setSavedDetailId(null), [detailId]);
  if (!(selectedIds.length > 0 || exportJob)) return null;
  return (
    <aside
      className="workspaceDetail"
      aria-label={t("상세와 작업")}
      id="employee-detail"
      tabIndex={-1}
    >
      {detailId && (
        <header className="employeeDetailHeader">
          <h2>{t("사원 상세")}</h2>
          {mode === "browse" &&
            canEdit &&
            currentEmployee &&
            currentEmployee.status !== "RETIRED" &&
            selectedIds.length === 1 && (
              <EmployeeEditor
                key={currentEmployee.id}
                employee={currentEmployee}
                me={me}
                onSaved={(updated) => {
                  const { name, status } = query.filters;
                  if (
                    (name &&
                      updated.name !== currentEmployee.name &&
                      !updated.name
                        .toLowerCase()
                        .includes(name.toLowerCase())) ||
                    (status && updated.status !== status)
                  ) {
                    setSelectedIds([]);
                    setRefresh((n) => n + 1);
                    setNotice(t("사원 정보를 저장했습니다."));
                    return;
                  }
                  setDetail({ ...currentDetail, employee: updated });
                  setSavedDetailId(updated.id);
                  setDetailRevision((n) => n + 1);
                }}
                onReload={() => {
                  setDetail(null);
                  setSavedDetailId(null);
                  setDetailRevision((n) => n + 1);
                }}
              />
            )}
          <a className="employeeDetailJump" href="#employee-list">
            {t("목록으로")}
          </a>
        </header>
      )}
      {detailId && !currentEmployee && (
        <p role={currentDetail ? "alert" : "status"}>
          {currentDetail
            ? t("사원 상세를 불러오지 못했습니다.")
            : t("사원 상세를 불러오는 중입니다.")}
        </p>
      )}
      {currentEmployee && (
        <>
          {savedDetailId === currentEmployee.id && (
            <p role="status" className="employeeSaved">
              {t("사원 정보를 저장했습니다.")}
            </p>
          )}
          <div className="detailCard">
            <div className="employeeIdentity">
              <div className="employeePortrait" aria-hidden="true">
                <WorkspaceIcon name="user" />
              </div>
              <div className="employeeIdentityText">
                <strong>{currentEmployee.name}</strong>
                <span>
                  {currentEmployee.employeeNo} / {currentEmployee.orgName}
                </span>
              </div>
              <EmployeeStatusBadge status={currentEmployee.status} />
            </div>
            <dl>
              <div>
                <dt>{t("직책")}</dt>
                <dd>{currentEmployee.position || t("미지정")}</dd>
              </div>
              <div>
                <dt>{t("입사일")}</dt>
                <dd>{currentEmployee.hireDate}</dd>
              </div>
              {currentEmployee.retiredOn && (
                <div>
                  <dt>{t("퇴직일")}</dt>
                  <dd>{currentEmployee.retiredOn}</dd>
                </div>
              )}
              {me.fields.contact?.read && (
                <div>
                  <dt>{t("이메일")}</dt>
                  <dd>{currentEmployee.email || t("미지정")}</dd>
                </div>
              )}
              {me.fields.salary?.read && (
                <div>
                  <dt>{t("월급")}</dt>
                  <dd>
                    {formatDecimal(currentEmployee.monthlySalary) ||
                      t("미지정")}
                    {me.permissions.includes("payroll.manage") &&
                      (me.dataScope === "ALL" || me.dataScope === "ORG") && (
                        <ActionButton
                          onClick={() =>
                            void requestAction({
                              href:
                                "/pay-profiles?employeeId=" +
                                currentEmployee.id,
                            })
                          }
                        >
                          {t("급여 기준 보기")}
                        </ActionButton>
                      )}
                  </dd>
                </div>
              )}
            </dl>
          </div>
          <section>
            <h3>
              {t("첨부")}{" "}
              <span className="employeeFileCount">
                {currentDetail.files.length}
              </span>
            </h3>
            {me.permissions.includes("file.upload") && (
              <>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".png,.pdf,image/png,application/pdf"
                  aria-label={t("첨부할 PNG 또는 PDF 파일")}
                />
                <ActionButton
                  onClick={() => void uploadFile()}
                  disabled={fileBusy}
                >
                  {t("첨부 업로드")}
                </ActionButton>
              </>
            )}
            <ul>
              {currentDetail.files.map((file) => (
                <li key={file.id}>
                  <span>{file.originalName}</span>
                  <small>
                    {file.state === "AVAILABLE"
                      ? file.scanStatus === "WAIVED"
                        ? t("테스트 파일 검사 면제")
                        : t("검사 완료, 다운로드 가능")
                      : file.state === "QUARANTINED"
                        ? t("검사 대기, 격리")
                        : t("삭제 중")}
                  </small>
                  {me.permissions.includes("file.download") &&
                    file.state === "AVAILABLE" && (
                      <a href={`/api/files/${file.id}/content`}>
                        {t("다운로드")}
                      </a>
                    )}
                  {me.permissions.includes("file.delete") && (
                    <ActionButton onClick={() => void deleteFile(file.id)}>
                      {t("삭제")}
                    </ActionButton>
                  )}
                </li>
              ))}
            </ul>
          </section>
        </>
      )}
      {(exportJob || (canExport && selectedIds.length > 0)) && (
        <section>
          <h3>{t("출력 작업")}</h3>
          {canExport && selectedIds.length > 0 && (
            <div className="selectedExport">
              <span>
                {t("선택")} {selectedIds.length}
                {t("건")}
              </span>
              <ExportActions
                selected
                onRequest={(format) => void exportData(format, true)}
                disabled={busy || exportBusy}
                pending={exportPending?.selected ? exportPending.format : null}
              />
            </div>
          )}
          {exportJob && (
            <ExportResult
              {...exportJob}
              downloadHref={`/api/exports/${exportJob.jobId}/content`}
            />
          )}
        </section>
      )}
    </aside>
  );
}
