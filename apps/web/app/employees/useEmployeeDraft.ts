"use client";
import { useCallback, useMemo, useReducer, useRef, useState } from "react";
import ko from "zod/v4/locales/ko.js";
import { employeeValues } from "@/packages/contracts/employees";
import type {
  BatchSaveRequest,
  EmployeeRow,
} from "@/packages/contracts/employees";
import type { GridEditingCell } from "@/packages/grid/DataGrid";
import type { WorkspaceUser } from "../useWorkspaceUser";
import { editableFields } from "./columns";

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

const fieldValidation = { error: ko().localeError };

/** 일괄편집 초안 행, 서버에 보낼 변경 목록, 저장이 돌려준 행별 오류. */
export function useEmployeeDraft(me: WorkspaceUser | null) {
  const [baseRows, setBaseRows] = useState<EmployeeRow[]>([]);
  const [draftState, dispatchDraft] = useReducer(draftReducer, {
    rows: [],
    undo: [],
    redo: [],
  });
  const draftRows = draftState.rows;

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

  return {
    baseRows,
    setBaseRows,
    draftState,
    draftRows,
    dispatchDraft,
    changes,
    changesRef,
    hasDraftChanges,
    rowErrors,
    setRowErrors,
    cellErrors,
  };
}
export type EmployeeDraft = ReturnType<typeof useEmployeeDraft>;
