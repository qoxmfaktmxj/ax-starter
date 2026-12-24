"use client";
import { useCallback, useEffect, useState } from "react";
import { employeeUpdate } from "@/packages/contracts/employees";
import { businessDate } from "@/packages/core/time-zone";
import type {
  EmployeeQuery,
  EmployeeRow,
} from "@/packages/contracts/employees";
import {
  canEditGridCell,
  type GridCellChange,
  type GridColumn,
} from "@/packages/grid/DataGrid";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import { clientUuid } from "../clientUuid";
import type { WorkspaceUser } from "../useWorkspaceUser";
import { editableFields, type EmployeeMode } from "./columns";
import { jsonPost } from "./employee-http";
import type { EmployeeDraft } from "./useEmployeeDraft";
import type { EmployeeSave } from "./useEmployeeSave";

/** 일괄편집 행 불러오기와 초안을 바꾸는 명령(셀 편집, 붙여넣기, 되돌리기, 추가, 삭제 예정). */
export function useEmployeeBatchEdit({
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
}: {
  me: WorkspaceUser | null;
  mode: EmployeeMode;
  query: EmployeeQuery;
  refresh: number;
  columns: GridColumn[];
  draft: EmployeeDraft;
  saving: EmployeeSave;
  selectedIds: string[];
  setSelectedIds: (ids: string[]) => void;
  setLoading: (loading: boolean) => void;
  setCount: (count: number) => void;
  setCountCapped: (capped: boolean) => void;
  setError: (text: string) => void;
  setNotice: (text: string) => void;
}) {
  const { t } = useLanguage();
  const { baseRows, setBaseRows, draftRows, dispatchDraft, setRowErrors } =
    draft;
  const { busy, setConflicts, requestRef, commitEditingRef, expiredText } =
    saving;
  // 추가 대화상자의 입력. org는 새 행이 따라갈 조직을 가진 행이다.
  const [adding, setAdding] = useState<{
    org: EmployeeRow;
    employeeNo: string;
    name: string;
  } | null>(null);
  const [deleteQuestion, setDeleteQuestion] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");

  const loadBatch = useCallback(
    async (signal: AbortSignal) => {
      setLoading(true);
      setLoadError("");
      setBaseRows([]);
      dispatchDraft({ type: "reset", rows: [] });
      setSelectedIds([]);
      setCount(0);
      setCountCapped(false);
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
        requestRef.current = null;
      } catch (cause) {
        if (signal.aborted) return;
        setLoadError(
          cause instanceof Error
            ? cause.message
            : "편집할 행을 불러오지 못했습니다",
        );
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [
      query,
      setLoading,
      setBaseRows,
      setCount,
      setCountCapped,
      dispatchDraft,
      setError,
      setRowErrors,
      setSelectedIds,
      requestRef,
    ],
  );

  useEffect(() => {
    if (mode !== "batch-edit" || !me || expiredText !== null) return;
    const controller = new AbortController();
    void loadBatch(controller.signal);
    return () => controller.abort();
  }, [mode, me, loadBatch, refresh, expiredText]);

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
    setAdding({ org, employeeNo: "", name: "" });
  }

  function confirmAdd() {
    if (!adding) return;
    const { org, employeeNo, name } = adding;
    setAdding(null);
    const newRow: EmployeeRow = {
      id: `new-${clientUuid()}`,
      employeeNo,
      name,
      orgId: org.orgId,
      orgName: org.orgName,
      position: "",
      hireDate: businessDate(),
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
    setDeleteQuestion(
      formatMessage(
        t(
          "{0} 사원을 삭제 예정으로 표시할까요? 저장 전에는 복구할 수 있습니다.",
        ),
        [names],
      ),
    );
  }

  function confirmDelete() {
    setDeleteQuestion(null);
    dispatchDraft({
      type: "change",
      update: (rows) => rows.filter((row) => !selectedIds.includes(row.id)),
    });
    setSelectedIds([]);
    setNotice("삭제 예정 행은 저장할 때 반영됩니다.");
  }

  return {
    loadError,
    editCell,
    applyCells,
    restoreDraft,
    addRow,
    adding,
    setAdding,
    confirmAdd,
    deleteSelected,
    deleteQuestion,
    setDeleteQuestion,
    confirmDelete,
  };
}
export type EmployeeBatchEdit = ReturnType<typeof useEmployeeBatchEdit>;
