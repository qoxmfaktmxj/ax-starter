"use client";
import {
  useLanguage,
  formatMessage,
} from "../../../../packages/ui/i18n/LanguageProvider";

import ko from "zod/v4/locales/ko.js";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  employeeUpdate,
  employeeValues,
} from "../../../../packages/contracts/employees";
import type {
  BatchSaveRequest,
  BatchSaveResult,
  EmployeeQuery,
  EmployeeRow,
} from "../../../../packages/contracts/employees";
import {
  DataGrid,
  canEditGridCell,
  type GridCellChange,
  type GridEditingCell,
  type GridColumn,
  type GridSort,
} from "../../../../packages/grid/DataGrid";
import { formatDecimal } from "../../../../packages/ui/formatDecimal";
import { EmployeeStatusBadge } from "../../../../packages/ui/workspace/EmployeeStatusBadge";
import { employeeStatusLabel } from "@/packages/contracts/employees";
import { EmployeeEditor } from "./EmployeeEditor";
import { jsonPost } from "./employee-http";
import "./employee-workspace.css";
import { clientUuid } from "../clientUuid";
import { DirtyDialog } from "../../../../packages/ui/DirtyDialog";
import { groupwareMenu, availableShortcuts } from "../home/navigation";
import {
  isLeavingWorkspace,
  leaveWorkspace,
  signOutWorkspace,
} from "../leaveWorkspace";
import {
  ExportActions,
  ExportResult,
} from "../../../../packages/ui/workspace/ExportActions";
import { WorkspaceIcon } from "../../../../packages/ui/workspace/WorkspaceIcon";
import {
  WorkspaceShell,
  SearchPanel,
  ActionButton,
  SaveButton,
  GridLayout,
  GridPanel,
  TextField,
} from "../../../../packages/ui/workspace/Workspace";
import { useWorkspaceUser, scopeLabel } from "../useWorkspaceUser";
type FileInfo = {
  id: string;
  originalName: string;
  size: number;
  state: string;
  scanStatus: string;
};
type ExportInfo = {
  jobId: string;
  status: string;
  format: "xlsx" | "pdf";
  snapshotAt?: string | null;
  errorCode?: string | null;
};
type LeaveAction =
  | "reset-search"
  | "search"
  | "browse"
  | "batch-edit"
  | "logout"
  | { href: string };

const organizations = [
  { id: "11111111-1111-4111-8111-111111111111", name: "가상조직A" },
  { id: "22222222-2222-4222-8222-222222222222", name: "가상조직B" },
];
const fieldValidation = { error: ko().localeError };

const defaultQuery: EmployeeQuery = {
  filters: {},
  offset: 0,
  limit: 50,
  sort: [],
};
const editableFields = [
  "name",
  "position",
  "hireDate",
  "status",
  "email",
  "monthlySalary",
] as const;

type DraftState = {
  rows: EmployeeRow[];
  undo: EmployeeRow[][];
  redo: EmployeeRow[][];
};

type DraftAction =
  | { type: "reset"; rows: EmployeeRow[] }
  | { type: "change"; update: (rows: EmployeeRow[]) => EmployeeRow[] }
  | { type: "undo" | "redo" };

function draftReducer(state: DraftState, action: DraftAction): DraftState {
  if (action.type === "reset") return { rows: action.rows, undo: [], redo: [] };
  if (action.type === "change") {
    const rows = action.update(state.rows);
    if (rows === state.rows) return state;
    return { rows, undo: [...state.undo.slice(-29), state.rows], redo: [] };
  }
  const from = state[action.type];
  if (!from.length) return state;
  const rows = from[from.length - 1];
  return {
    rows,
    undo:
      action.type === "undo"
        ? from.slice(0, -1)
        : [...state.undo.slice(-29), state.rows],
    redo:
      action.type === "redo"
        ? from.slice(0, -1)
        : [...state.redo.slice(-29), state.rows],
  };
}

export default function EmployeesPage() {
  const { t } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  const [mode, setMode] = useState<"browse" | "batch-edit">("browse");
  const [draftFilter, setDraftFilter] = useState({
    employeeNo: "",
    name: "",
    orgId: "",
    status: "",
  });
  const [query, setQuery] = useState<EmployeeQuery>(defaultQuery);
  const [count, setCount] = useState(0);
  const [countCapped, setCountCapped] = useState(false);
  const [baseRows, setBaseRows] = useState<EmployeeRow[]>([]);
  const [draftState, dispatchDraft] = useReducer(draftReducer, {
    rows: [],
    undo: [],
    redo: [],
  });
  const draftRows = draftState.rows;
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const detailId = selectedIds.find((id) => !id.startsWith("new-"));
  const [detail, setDetail] = useState<{
    id: string;
    employee: EmployeeRow | null;
    files: FileInfo[];
  } | null>(null);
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
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [conflicts, setConflicts] = useState<
    { rowId: string; currentVersion: number }[]
  >([]);
  const [reportedErrors, setRowErrors] = useState<
    { rowKey: string; field?: string; message: string; schemaIssue?: boolean }[]
  >([]);
  const rowErrors = useMemo(
    () =>
      reportedErrors.flatMap((issue) => {
        if (!issue.field) return [issue];
        const row = draftRows.find((item) => item.id === issue.rowKey);
        if (!row) return [];
        if (
          !issue.schemaIssue ||
          !Object.hasOwn(employeeValues.shape, issue.field)
        )
          return [issue];
        const field = issue.field as keyof typeof employeeValues.shape;
        const result = employeeValues.shape[field].safeParse(
          row[field],
          fieldValidation,
        );
        if (result.success) return [];
        const reason = result.error.issues[0];
        let message = reason.message;
        if (
          reason.code === "too_small" &&
          reason.origin === "string" &&
          reason.minimum === 1
        )
          message = "값을 입력하세요.";
        if (reason.code === "too_big" && reason.origin === "string")
          message = `${reason.maximum}자 이내로 입력하세요.`;
        return [{ ...issue, message }];
      }),
    [reportedErrors, draftRows],
  );
  const cellErrors = useMemo(
    () =>
      rowErrors.flatMap((issue) =>
        issue.field
          ? [
              {
                rowId: issue.rowKey,
                field: issue.field === "orgId" ? "orgName" : issue.field,
                message: issue.message,
              },
            ]
          : [],
      ),
    [rowErrors],
  );
  const [focusTarget, setFocusTarget] = useState<{
    rowId: string;
    field?: string;
    nonce: number;
  } | null>(null);
  const [savedDetailId, setSavedDetailId] = useState<string | null>(null);
  useEffect(() => setSavedDetailId(null), [detailId]);
  const [detailRevision, setDetailRevision] = useState(0);
  const [refresh, setRefresh] = useState(0);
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
  const fileInput = useRef<HTMLInputElement>(null);

  const changes = useMemo<BatchSaveRequest["changes"]>(() => {
    const original = new Map(baseRows.map((row) => [row.id, row]));
    const current = new Map(draftRows.map((row) => [row.id, row]));
    const result: BatchSaveRequest["changes"] = [];
    for (const row of draftRows) {
      if (row.status === "RETIRED") continue;
      if (row.id.startsWith("new-")) {
        result.push({
          kind: "insert",
          clientRowId: row.id,
          values: {
            employeeNo: row.employeeNo,
            name: row.name,
            orgId: row.orgId,
            position: row.position,
            hireDate: row.hireDate,
            status: row.status,
            email: row.email ?? "",
            ...(me?.fields.salary?.write
              ? { monthlySalary: row.monthlySalary ?? null }
              : {}),
          },
        });
        continue;
      }
      const before = original.get(row.id);
      if (!before) continue;
      const values: Record<string, string | null> = {};
      for (const field of editableFields) {
        if (row[field] !== before[field]) values[field] = row[field] ?? null;
      }
      if (Object.keys(values).length)
        result.push({
          kind: "update",
          rowId: row.id,
          rowVersion: before.rowVersion,
          values,
        });
    }
    for (const row of baseRows)
      if (!current.has(row.id))
        result.push({
          kind: "delete",
          rowId: row.id,
          rowVersion: row.rowVersion,
        });
    return result;
  }, [baseRows, draftRows, me]);
  const dirty = changes.length > 0;
  const changesRef = useRef(changes);
  changesRef.current = changes;

  const hasDraftChanges = useCallback(
    (cell: GridEditingCell | null) => {
      const pending = changesRef.current;
      if (!cell) return pending.length > 0;
      const base = baseRows.find((row) => row.id === cell.rowId);
      return (
        !base ||
        String(base[cell.field as keyof EmployeeRow] ?? "") !==
          String(cell.value ?? "") ||
        pending.some(
          (change) =>
            change.kind !== "update" ||
            change.rowId !== cell.rowId ||
            Object.keys(change.values).some((field) => field !== cell.field),
        )
      );
    },
    [baseRows],
  );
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

  const columns = useMemo<GridColumn[]>(() => {
    const number: GridColumn = {
      field: "employeeNo",
      label: "사번",
      kind: "text",
      display: "identifier",
      editable: false,
    };
    const name: GridColumn = {
      field: "name",
      label: "이름",
      kind: "text",
      display: "person",
      editable: true,
    };
    const position: GridColumn = {
      field: "position",
      sortable: false,
      label: "직책",
      kind: "text",
      editable: true,
    };
    const status: GridColumn = {
      field: "status",
      label: "상태",
      kind: "status",
      editable: true,
    };
    const date: GridColumn = {
      field: "hireDate",
      label: "입사일",
      kind: "date",
      editable: true,
    };
    return [
      ...(mode === "browse" ? [name, number] : [number, name]),
      {
        field: "orgName",
        label: "조직",
        kind: "text",
        editable: false,
        sortable: false,
      },
      ...(mode === "browse" ? [position, status, date] : [date]),
      ...(me?.fields.salary?.read
        ? [
            {
              field: "monthlySalary" as const,
              sortable: false,
              label: "월급",
              kind: "decimal" as const,
              editable: Boolean(me.fields.salary.write),
              editableForRow: (id: string) => id.startsWith("new-"),
            },
          ]
        : []),
      ...(mode === "batch-edit" ? [position, status] : []),
      ...(me?.fields.contact?.read
        ? [
            {
              field: "email" as const,
              sortable: false,
              label: "이메일",
              kind: "text" as const,
              editable: Boolean(me.fields.contact.write),
            },
          ]
        : []),
    ];
  }, [me, mode]);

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

  const loadBatch = useCallback(
    async (signal: AbortSignal) => {
      setLoading(true);
      try {
        const { status, data } = await jsonPost<{
          rows: EmployeeRow[];
          cappedCount: number;
          countCapped: boolean;
          message?: string;
        }>("/api/employees/query", { ...query, offset: 0, limit: 100 });
        if (signal.aborted) return;
        if (status !== 200)
          throw new Error(data.message ?? "편집할 행을 불러오지 못했습니다");
        const editableRows = data.rows.filter(
          (row) => row.status !== "RETIRED",
        );
        setBaseRows(editableRows);
        setCount(data.cappedCount);
        setCountCapped(data.countCapped);
        dispatchDraft({ type: "reset", rows: editableRows });
        setError("");
        setRowErrors([]);
        setSelectedIds([]);
        requestRef.current = null;
      } catch (cause) {
        setError(
          cause instanceof Error
            ? cause.message
            : "편집할 행을 불러오지 못했습니다",
        );
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [query],
  );

  useEffect(() => {
    if (mode !== "batch-edit" || !me || expiredText !== null) return;
    const controller = new AbortController();
    void loadBatch(controller.signal);
    return () => controller.abort();
  }, [mode, me, loadBatch, refresh, expiredText]);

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

  function editCell(id: string, field: string, value: unknown) {
    if (
      !editableFields.includes(field as (typeof editableFields)[number]) ||
      !canEditGridCell(
        columns.find((c) => c.field === field),
        id,
      ) ||
      busy
    )
      return;
    dispatchDraft({
      type: "change",
      update: (rows) => {
        const nextValue =
          field === "monthlySalary" && (value == null || value === "")
            ? null
            : String(value ?? "");
        if (
          !rows.some(
            (row) =>
              row.id === id && row[field as keyof EmployeeRow] !== nextValue,
          )
        )
          return rows;
        return rows.map((row) =>
          row.id === id ? { ...row, [field]: nextValue } : row,
        );
      },
    });
    setError("");
    setConflicts([]);
  }

  function applyCells(changes: GridCellChange[]) {
    if (mode !== "batch-edit" || busy)
      throw new Error("지금은 붙여넣을 수 없습니다.");
    const patches = new Map<string, Record<string, string | null>>();
    for (const { rowId, field, value } of changes) {
      const column = columns.find((item) => item.field === field);
      if (
        !column ||
        !canEditGridCell(column, rowId) ||
        !draftRows.some((row) => row.id === rowId)
      )
        throw new Error("편집할 수 없는 셀이 포함돼 있습니다.");
      const input =
        field === "status"
          ? value === "재직"
            ? "ACTIVE"
            : value === "휴직"
              ? "LEAVE"
              : value
          : field === "monthlySalary" && value === ""
            ? null
            : value;
      const parsed = employeeUpdate.safeParse({ [field]: input });
      if (!parsed.success)
        throw new Error(
          `${column.label}: ${parsed.error.issues[0]?.message ?? "값을 확인하세요."}`,
        );
      patches.set(rowId, {
        ...patches.get(rowId),
        [field]: (parsed.data as Record<string, string | null>)[field],
      });
    }
    dispatchDraft({
      type: "change",
      update: (rows) => {
        let changed = false;
        const next = rows.map((row) => {
          const patch = patches.get(row.id);
          if (
            !patch ||
            !Object.entries(patch).some(
              ([field, value]) => row[field as keyof EmployeeRow] !== value,
            )
          )
            return row;
          changed = true;
          return { ...row, ...patch };
        });
        return changed ? next : rows;
      },
    });
    setError("");
    setConflicts([]);
  }

  function restoreDraft(direction: "undo" | "redo") {
    if (busy) return;
    commitEditingRef.current?.();
    dispatchDraft({ type: direction });
    setError("");
    setConflicts([]);
  }

  function addRow() {
    const org = draftRows[0] ?? baseRows[0];
    if (!org) {
      setError("조회 결과가 없어 추가할 조직을 확인할 수 없습니다");
      return;
    }
    const employeeNo = window.prompt(
      "새 사번을 입력하세요. 영문 대문자, 숫자, 하이픈을 사용할 수 있습니다.",
    );
    if (!employeeNo) return;
    const name = window.prompt("새 사원의 이름을 입력하세요.");
    if (!name) return;
    const newRow: EmployeeRow = {
      id: `new-${clientUuid()}`,
      employeeNo,
      name,
      orgId: org.orgId,
      orgName: org.orgName,
      position: "",
      hireDate: new Date().toISOString().slice(0, 10),
      status: "ACTIVE",
      email: "",
      ...(me?.fields.salary?.read ? { monthlySalary: null } : {}),
      rowVersion: 1,
    };
    dispatchDraft({
      type: "change",
      update: (rows) => [newRow, ...rows],
    });
    setNotice("새 행을 추가했습니다. 필요한 항목을 확인한 뒤 저장하세요.");
  }

  function deleteSelected() {
    if (!selectedIds.length) return;
    const names = draftRows
      .filter((row) => selectedIds.includes(row.id))
      .map((row) => row.name)
      .join(", ");
    if (
      !window.confirm(
        formatMessage(
          t(
            "{0} 사원을 삭제 예정으로 표시할까요? 저장 전에는 복구할 수 있습니다.",
          ),
          [names],
        ),
      )
    )
      return;
    dispatchDraft({
      type: "change",
      update: (rows) => rows.filter((row) => !selectedIds.includes(row.id)),
    });
    setSelectedIds([]);
    setNotice("삭제 예정 행은 저장할 때 반영됩니다.");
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
        <p role="alert" ref={expiredNotice} tabIndex={-1}>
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
            setExpiredText("");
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
  const { employeeNo, name, orgId, status } = query.filters;
  const appliedFilters = [
    employeeNo && `사번 ${employeeNo}`,
    name && `이름 ${name}`,
    organizations.find((org) => org.id === orgId)?.name,
    status && employeeStatusLabel(status),
  ].filter(Boolean);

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
        <SearchPanel
          pending={loading}
          disabled={busy}
          id="employee-query"
          aria-label={t("사원 검색")}
          onSubmit={(event) => {
            event.preventDefault();
            requestAction("search");
          }}
        >
          <h2>
            <WorkspaceIcon name="search" />
            {t("검색 조건")}
          </h2>
          <TextField
            label={t("사번")}
            placeholder={t("사번 입력")}
            value={draftFilter.employeeNo}
            onChange={(event) =>
              setDraftFilter({
                ...draftFilter,
                employeeNo: event.target.value,
              })
            }
          />
          <TextField
            label={t("이름")}
            type="search"
            placeholder={t("사원 이름 검색")}
            value={draftFilter.name}
            onChange={(event) =>
              setDraftFilter({ ...draftFilter, name: event.target.value })
            }
          />
          <label>
            {t("조직")}
            <select
              value={draftFilter.orgId}
              onChange={(event) =>
                setDraftFilter({
                  ...draftFilter,
                  orgId: event.target.value,
                })
              }
            >
              <option value="">{t("전체")}</option>
              {organizations.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("상태")}
            <select
              value={draftFilter.status}
              onChange={(event) =>
                setDraftFilter({
                  ...draftFilter,
                  status: event.target.value,
                })
              }
            >
              <option value="">{t("전체")}</option>
              <option value="ACTIVE">{t("재직")}</option>
              <option value="LEAVE">{t("휴직")}</option>
              <option value="RETIRED">{t("퇴직")}</option>
            </select>
          </label>
          <ActionButton
            className="employeeReset"
            disabled={
              busy ||
              loading ||
              (!Object.values(draftFilter).some(Boolean) &&
                !Object.keys(query.filters).length)
            }
            onClick={() => void requestAction("reset-search")}
          >
            {t("초기화")}
          </ActionButton>
        </SearchPanel>
        <div className="employeeResults workspaceResultArea">
          <div className="employeeList">
            <GridLayout>
              <GridPanel>
                <header
                  className="employeeListHeader"
                  id="employee-list"
                  tabIndex={-1}
                >
                  <h2>{t("사원 목록")}</h2>
                  <span className="resultCount">
                    {t("전체")}{" "}
                    {countCapped
                      ? t("10,000건 이상")
                      : formatMessage(t("{0}건"), [count])}
                  </span>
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
                          !exportPending?.selected
                            ? exportPending?.format
                            : null
                        }
                      />
                    )}
                    {canEdit && (
                      <button
                        disabled={busy || loading}
                        className="modeAction"
                        onClick={() =>
                          requestAction(
                            mode === "browse" ? "batch-edit" : "browse",
                          )
                        }
                      >
                        <WorkspaceIcon
                          name={mode === "browse" ? "edit" : "list"}
                        />
                        {mode === "browse" ? t("일괄편집") : t("조회형")}
                      </button>
                    )}
                  </div>
                </header>
                {appliedFilters.length > 0 && (
                  <p className="employeeApplied">
                    {t("적용한 조건:")} {appliedFilters.join(", ")}
                  </p>
                )}
                {mode === "batch-edit" && (
                  <div className="workspaceToolbar">
                    <button
                      onClick={addRow}
                      disabled={
                        !me.permissions.includes("emp.create") ||
                        busy ||
                        loading ||
                        draftRows.length >= 100
                      }
                    >
                      {t("추가")}
                    </button>
                    <button
                      onClick={deleteSelected}
                      disabled={
                        busy ||
                        !selectedIds.length ||
                        !me.permissions.includes("emp.delete")
                      }
                    >
                      {t("삭제")}
                    </button>
                    <SaveButton
                      count={changes.length}
                      pending={busy}
                      onPointerDown={() => commitEditingRef.current?.()}
                      onClick={() => void saveAndContinue()}
                      disabled={loading || (!dirty && !editing)}
                    />
                    <button
                      onClick={() => restoreDraft("undo")}
                      disabled={busy || draftState.undo.length === 0}
                    >
                      {t("실행 취소")}
                    </button>
                    <button
                      onClick={() => restoreDraft("redo")}
                      disabled={busy || draftState.redo.length === 0}
                    >
                      {t("다시 실행")}
                    </button>
                    <span className={dirty ? "dirtyCount" : undefined}>
                      {t("변경")} {changes.length}
                      {t("건")}
                    </span>
                  </div>
                )}
                {mode === "batch-edit" && (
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
                  ) : (
                    <DataGrid
                      mode="batch-edit"
                      columns={columns}
                      rows={draftRows}
                      onCellChange={editCell}
                      onCellsChange={applyCells}
                      onUndo={() => restoreDraft("undo")}
                      onRedo={() => restoreDraft("redo")}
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
                  {loading && (
                    <p role="status">{t("행을 불러오고 있습니다.")}</p>
                  )}
                  {error && (
                    <p className="error" role="alert">
                      {t(error)}
                    </p>
                  )}
                  {conflicts.map((item) => (
                    <p key={item.rowId}>
                      {t("충돌 행")}{" "}
                      {draftRows.find((row) => row.id === item.rowId)
                        ?.employeeNo ?? item.rowId}
                      {t(": 현재 버전")} {item.currentVersion}
                    </p>
                  ))}
                  {rowErrors.map((item, index) => (
                    <p key={`${item.rowKey}:${item.field ?? ""}:${index}`}>
                      {t("입력 오류")}{" "}
                      {draftRows.find((row) => row.id === item.rowKey)
                        ?.employeeNo ?? item.rowKey}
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
                  {mode === "batch-edit" && !draftRows.length && !loading && (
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
          {(selectedIds.length > 0 || exportJob) && (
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
                          {currentEmployee.employeeNo} /{" "}
                          {currentEmployee.orgName}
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
                              (me.dataScope === "ALL" ||
                                me.dataScope === "ORG") && (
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
                        <button
                          onClick={() => void uploadFile()}
                          disabled={fileBusy}
                        >
                          {t("첨부 업로드")}
                        </button>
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
                            <button onClick={() => void deleteFile(file.id)}>
                              {t("삭제")}
                            </button>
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
                        pending={
                          exportPending?.selected ? exportPending.format : null
                        }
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
          )}
        </div>
      </section>
      <DirtyDialog
        open={Boolean(leaveAction)}
        count={changes.length}
        onContinue={() => setLeaveAction(null)}
        returnFocusRef={() => {
          if (!resumeEditor.current) return true;
          resumeEditor.current.resume();
          return false;
        }}
        onDiscard={() => {
          if (!leaveAction) return;
          const action = leaveAction;
          if (typeof action === "string" && action !== "logout") {
            setBaseRows([]);
            dispatchDraft({ type: "reset", rows: [] });
          }
          applyAction(action);
        }}
        onSave={() => {
          if (!leaveAction) return;
          retryDestination.current = leaveAction;
          setLeaveAction(null);
          void saveAndContinue();
        }}
      />
    </WorkspaceShell>
  );
}
