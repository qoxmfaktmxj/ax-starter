"use client";
import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type {
  BatchSaveResult,
  EmployeeQuery,
  EmployeeRow,
} from "@/packages/contracts/employees";
import type { GridColumn, GridEditingCell } from "@/packages/grid/DataGrid";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { clientUuid } from "../clientUuid";
import {
  isLeavingWorkspace,
  leaveWorkspace,
  signOutWorkspace,
} from "../leaveWorkspace";
import { defaultQuery, type EmployeeMode } from "./columns";
import { jsonPost } from "./employee-http";
import type { EmployeeDraft } from "./useEmployeeDraft";

export type LeaveAction =
  | "reset-search"
  | "search"
  | "browse"
  | "batch-edit"
  | "logout"
  | { href: string };
export type EmployeeFilter = {
  employeeNo: string;
  name: string;
  orgId: string;
  status: string;
};

/** 일괄 저장 요청과 진행 상태, 저장하지 않은 변경이 있을 때의 이동 확인, 만료 복구. */
export function useEmployeeSave({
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
}: {
  draft: EmployeeDraft;
  columns: GridColumn[];
  mode: EmployeeMode;
  setMode: (mode: EmployeeMode) => void;
  draftFilter: EmployeeFilter;
  setDraftFilter: (filter: EmployeeFilter) => void;
  setQuery: (query: EmployeeQuery) => void;
  queryGeneration: RefObject<number>;
  setSelectedIds: (ids: string[]) => void;
  setRefresh: Dispatch<SetStateAction<number>>;
  setNotice: (text: string) => void;
  setError: (text: string) => void;
  setDetail: (detail: null) => void;
  setExportJob: (job: null) => void;
}) {
  const { t } = useLanguage();
  const {
    changesRef,
    hasDraftChanges,
    setBaseRows,
    dispatchDraft,
    setRowErrors,
  } = draft;
  const [busy, setBusy] = useState(false);
  const [conflicts, setConflicts] = useState<
    { rowId: string; currentVersion: number }[]
  >([]);
  const [focusTarget, setFocusTarget] = useState<{
    rowId: string;
    field?: string;
    nonce: number;
  } | null>(null);
  const [leaveAction, setLeaveAction] = useState<LeaveAction | null>(null);
  const retryDestination = useRef<LeaveAction | null>(null);
  const [expiredText, setExpiredText] = useState<string | null>(null);
  const expiredNotice = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (expiredText !== null) expiredNotice.current?.focus();
  }, [expiredText]);
  const requestRef = useRef<{ payload: string; id: string } | null>(null);
  const savingRef = useRef(false);
  const commitEditingRef = useRef<(() => void) | null>(null);
  const readEditorRef = useRef<(() => GridEditingCell | null) | null>(null);
  const resumeEditor = useRef<GridEditingCell | null>(null);
  const checkingLeave = useRef(false);

  useEffect(() => {
    if (mode !== "batch-edit") return;
    const warn = (event: BeforeUnloadEvent) => {
      if (isLeavingWorkspace()) return;
      if (
        expiredText !== null ||
        hasDraftChanges(readEditorRef.current?.() ?? null)
      ) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [mode, hasDraftChanges, expiredText]);

  function recoverEmployeeDraft() {
    const pendingChanges = changesRef.current;
    if (!pendingChanges.length) {
      leaveWorkspace("/login");
      return;
    }
    const ownText = pendingChanges
      .flatMap((change) =>
        change.kind === "delete"
          ? []
          : Object.entries(change.values)
              .filter(
                ([field, value]) =>
                  value != null &&
                  value !== "" &&
                  (change.kind === "update" ||
                    [
                      "employeeNo",
                      "name",
                      "position",
                      "email",
                      "monthlySalary",
                    ].includes(field)),
              )
              .map(
                ([field, value]) =>
                  `${t(columns.find((column) => column.field === field)?.label ?? field)}: ${value}`,
              ),
      )
      .join("\n");
    setExpiredText(ownText);
    retryDestination.current = null;
    requestRef.current = null;
    setLeaveAction(null);
    setBaseRows([]);
    setSelectedIds([]);
    setDetail(null);
    setExportJob(null);
    dispatchDraft({ type: "reset", rows: [] });
  }

  function applyAction(action: LeaveAction) {
    setLeaveAction(null);
    if (typeof action === "object") {
      leaveWorkspace(action.href);
      return;
    }
    if (action === "logout") {
      if (savingRef.current) return;
      savingRef.current = true;
      setBusy(true);
      void signOutWorkspace(recoverEmployeeDraft)
        .catch(() => setError("로그아웃하지 못했습니다. 다시 시도하세요."))
        .finally(() => {
          savingRef.current = false;
          setBusy(false);
        });
      return;
    }
    setNotice("");
    setError("");
    setConflicts([]);
    setRowErrors([]);
    if (action !== mode) queryGeneration.current++;
    if (action === "reset-search") {
      setDraftFilter({ employeeNo: "", name: "", orgId: "", status: "" });
      setSelectedIds([]);
      setQuery(defaultQuery);
      setRefresh((n) => n + 1);
    } else if (action === "search") {
      setSelectedIds([]);
      setQuery({
        filters: {
          ...(draftFilter.employeeNo
            ? { employeeNo: draftFilter.employeeNo }
            : {}),
          ...(draftFilter.name ? { name: draftFilter.name } : {}),
          ...(draftFilter.orgId ? { orgId: draftFilter.orgId } : {}),
          ...(draftFilter.status
            ? { status: draftFilter.status as EmployeeRow["status"] }
            : {}),
        },
        offset: 0,
        limit: 50,
        sort: [],
      });
      setRefresh((value) => value + 1);
    } else setMode(action);
  }

  async function requestAction(action: LeaveAction) {
    if (busy || savingRef.current || checkingLeave.current || leaveAction)
      return;
    retryDestination.current = null;
    checkingLeave.current = true;
    try {
      resumeEditor.current = readEditorRef.current?.() ?? null;
      const modified = hasDraftChanges(resumeEditor.current);
      commitEditingRef.current?.();
      // 아직 React 초안에 전달되지 않은 입력도 이동 판정에 포함한다.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (modified || changesRef.current.length) setLeaveAction(action);
      else applyAction(action);
    } finally {
      checkingLeave.current = false;
    }
  }

  async function save(): Promise<boolean> {
    if (savingRef.current) return false;
    savingRef.current = true;
    commitEditingRef.current?.();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const pendingChanges = changesRef.current;
    if (!pendingChanges.length) {
      savingRef.current = false;
      return true;
    }
    setBusy(true);
    setError("");
    setNotice("");
    setConflicts([]);
    setRowErrors([]);
    try {
      const payload = JSON.stringify(pendingChanges);
      if (!requestRef.current || requestRef.current.payload !== payload)
        requestRef.current = { payload, id: clientUuid() };
      const { status, data } = await jsonPost<
        BatchSaveResult & {
          message?: string;
          issues?: { path: (string | number)[]; message: string }[];
        }
      >("/api/employees/batch", {
        requestId: requestRef.current.id,
        changes: pendingChanges,
      });
      if (status === 401) {
        recoverEmployeeDraft();
        return false;
      }
      if (status === 200 && data.ok) {
        setNotice(`${pendingChanges.length}건을 저장했습니다.`);
        setBaseRows([]);
        dispatchDraft({ type: "reset", rows: [] });
        setSelectedIds([]);
        requestRef.current = null;
        setRefresh((value) => value + 1);
        return true;
      }
      if (data.ok === false && Array.isArray(data.conflicts)) {
        setConflicts(data.conflicts);
        setRowErrors(data.rowErrors);
        if (data.conflicts[0]) setSelectedIds([data.conflicts[0].rowId]);
        const first =
          data.rowErrors[0] ??
          (data.conflicts[0] ? { rowKey: data.conflicts[0].rowId } : undefined);
        if (first)
          setFocusTarget({
            rowId: first.rowKey,
            field:
              "field" in first && first.field === "orgId"
                ? "orgName"
                : "field" in first
                  ? first.field
                  : undefined,
            nonce: Date.now(),
          });
        setError(
          data.conflicts.length
            ? "다른 저장으로 내용이 변경됐습니다. 입력을 유지했습니다. 최신 값을 확인하고 수정하세요."
            : (data.rowErrors[0]?.message ?? "입력값을 확인하세요"),
        );
      } else {
        const issues = (data.issues ?? []).flatMap((issue) => {
          const [group, index, , field] = issue.path;
          const change =
            group === "changes" && typeof index === "number"
              ? pendingChanges[index]
              : undefined;
          if (!change) return [];
          return [
            {
              rowKey:
                change.kind === "insert" ? change.clientRowId : change.rowId,
              field: typeof field === "string" ? field : undefined,
              message: issue.message,
              schemaIssue: true,
            },
          ];
        });
        setRowErrors(issues);
        if (issues.length) {
          const { rowKey, field } = issues[0];
          setFocusTarget({
            rowId: rowKey,
            field: field === "orgId" ? "orgName" : field,
            nonce: Date.now(),
          });
        }
        setError(data.message ?? "저장을 완료하지 못했습니다");
      }
      return false;
    } catch {
      setError(
        "응답을 받지 못했습니다. 같은 요청으로 다시 저장할 수 있습니다.",
      );
      return false;
    } finally {
      setBusy(false);
      savingRef.current = false;
    }
  }

  async function saveAndContinue() {
    if (!(await save())) return;
    const destination = retryDestination.current;
    retryDestination.current = null;
    if (destination) applyAction(destination);
  }

  return {
    busy,
    conflicts,
    setConflicts,
    focusTarget,
    expiredText,
    setExpiredText,
    expiredNotice,
    requestRef,
    commitEditingRef,
    readEditorRef,
    requestAction,
    saveAndContinue,
    // DirtyDialog에 그대로 넘기는 속성.
    leaveDialog: {
      open: Boolean(leaveAction),
      onContinue: () => setLeaveAction(null),
      returnFocusRef: () => {
        if (!resumeEditor.current) return true;
        resumeEditor.current.resume();
        return false;
      },
      onDiscard: () => {
        if (!leaveAction) return;
        const action = leaveAction;
        if (typeof action === "string" && action !== "logout") {
          setBaseRows([]);
          dispatchDraft({ type: "reset", rows: [] });
        }
        applyAction(action);
      },
      onSave: () => {
        if (!leaveAction) return;
        retryDestination.current = leaveAction;
        setLeaveAction(null);
        void saveAndContinue();
      },
    },
  };
}
export type EmployeeSave = ReturnType<typeof useEmployeeSave>;
