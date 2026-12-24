"use client";
import { useLanguage } from "../ui/i18n/LanguageProvider";

import {
  AllCommunityModule,
  ModuleRegistry,
  type ColDef,
  type CellFocusedEvent,
  type CellMouseDownEvent,
  type CellMouseOverEvent,
  type GridApi,
  type GridState,
  type IDatasource,
  type ICellRendererParams,
} from "ag-grid-community";
import { WorkspaceIcon } from "../ui/workspace/WorkspaceIcon";
import { AgGridReact } from "ag-grid-react";
import {
  EmployeeStatusBadge,
  employeeStatusLabel,
} from "../ui/workspace/EmployeeStatusBadge";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { parseGridClipboard, serializeGridClipboard } from "./clipboard";
import { fillGridSeries } from "./fill";
import { formatDecimal } from "../ui/formatDecimal";
import { employeeGridTheme } from "./theme";
import "./grid.css";

ModuleRegistry.registerModules([AllCommunityModule]);

export type GridColumnKind = "text" | "date" | "status" | "decimal";

function PersonCell({ value }: ICellRendererParams<unknown, string>) {
  if (!value) return null;
  return (
    <span className="gridPerson">
      <span className="gridMonogram" aria-hidden="true">
        {Array.from(value.trim())[0]}
      </span>
      <span className="gridPersonName">{value}</span>
    </span>
  );
}

function EditableHeading({ displayName }: { displayName: string }) {
  return (
    <span className="gridEditableHeading">
      {displayName}
      <WorkspaceIcon name="edit" />
    </span>
  );
}

const editMinWidth = {
  person: 146,
  identifier: 84,
  decimal: 204,
  date: 116,
  status: 84,
  text: 104,
} as const;

// 조회 열은 상세 패널이 열리면 먼저 폭을 양보한다. 금액과 편집기는 입력에 필요한 폭을 유지한다.
const browseMinWidth = {
  ...editMinWidth,
  identifier: 72,
  date: 104,
  text: 84,
} as const;

export interface GridColumn {
  field: string;
  label: string;
  kind: GridColumnKind;
  display?: "person" | "identifier";
  /** 열의 최소 표시 너비(px). 지정하면 열 종류의 기본 최소 너비 대신 사용한다. */
  minWidth?: number;
  sortable?: boolean;
  editable: boolean;
  editableForRow?: (rowId: string) => boolean;
}
export function canEditGridCell(column: GridColumn | undefined, rowId: string) {
  return Boolean(column?.editable && (column.editableForRow?.(rowId) ?? true));
}

export interface GridSort {
  field: string;
  direction: "asc" | "desc";
}

export interface GridCellChange {
  rowId: string;
  field: string;
  value: string;
}

type GridCellError = { rowId: string; field: string; message: string };

function InvalidGridCell({
  eGridCell,
  value,
  valueFormatted,
  message,
  kind,
}: ICellRendererParams & {
  message: string;
  kind: GridColumnKind;
}) {
  useLayoutEffect(() => {
    eGridCell.setAttribute("aria-invalid", "true");
    eGridCell.setAttribute("aria-description", message);
    return () => {
      eGridCell.removeAttribute("aria-invalid");
      eGridCell.removeAttribute("aria-description");
    };
  }, [eGridCell, message]);
  return kind === "status" && value ? (
    <EmployeeStatusBadge status={String(value)} />
  ) : (
    (valueFormatted ?? String(value ?? ""))
  );
}

type GridPoint = { row: number; column: number };
type GridRange = { start: GridPoint; end: GridPoint };

function rangeBounds(range: GridRange) {
  return {
    top: Math.min(range.start.row, range.end.row),
    bottom: Math.max(range.start.row, range.end.row),
    left: Math.min(range.start.column, range.end.column),
    right: Math.max(range.start.column, range.end.column),
  };
}

export interface GridEditingCell {
  rowId: string;
  field: string;
  value: unknown;
  resume: () => void;
}

interface SharedGridProps {
  columns: GridColumn[];
  label?: string;
  singleSelection?: boolean;
  onSelectedIdsChange?: (ids: string[]) => void;
  onEditingChanged?: (editing: boolean) => void;
  commitEditingRef?: RefObject<(() => void) | null>;
  readEditorRef?: RefObject<(() => GridEditingCell | null) | null>;
  loading?: boolean;
  focusTarget?: { rowId: string; field?: string; nonce: number } | null;
  onGridMessage?: (message: string, isError: boolean) => void;
}

export interface BrowseGridProps<
  TRow extends { id: string },
> extends SharedGridProps {
  mode: "browse";
  pageSize?: number;
  selectOnRowClick?: boolean;
  refreshRevision?: number;
  onQueryPendingChange?: (pending: boolean) => void;
  onCellChange?: never;
  loadRows: (
    startRow: number,
    endRow: number,
    sort: GridSort[],
  ) => Promise<{ rows: TRow[]; total: number }>;
  rows?: never;
}

export interface BatchEditGridProps<
  TRow extends { id: string },
> extends SharedGridProps {
  mode: "batch-edit";
  cellErrors?: readonly GridCellError[];
  onCellChange: (rowId: string, field: string, value: unknown) => void;
  rows: TRow[];
  loadRows?: never;
  onCellsChange: (changes: GridCellChange[]) => void;
  onUndo: () => void;
  onRedo: () => void;
}

export type DataGridProps<TRow extends { id: string }> =
  | BrowseGridProps<TRow>
  | BatchEditGridProps<TRow>;

export function DataGrid<TRow extends { id: string }>(
  props: DataGridProps<TRow>,
) {
  const { t, language } = useLanguage();
  const restoreIds = useRef(new Set<string>());
  const loadRows = props.mode === "browse" ? props.loadRows : undefined;
  useLayoutEffect(() => {
    restoreIds.current.clear();
  }, [loadRows]);
  const [gridLocale, setGridLocale] = useState<{
    language: typeof language;
    mode?: typeof props.mode;
    state?: GridState;
  }>({ language });
  const [gridApi, setGridApi] = useState<GridApi<TRow> | null>(null);
  const gridLabel = t(props.label ?? "사원 목록");
  useLayoutEffect(() => {
    if (gridApi && !gridApi.isDestroyed())
      gridApi.setGridAriaProperty("label", gridLabel);
  }, [gridApi, gridLabel]);
  useLayoutEffect(() => {
    if (gridLocale.language === language || !gridApi || gridApi.isDestroyed())
      return;
    // 이전 표가 사라지기 전에 현재 편집 원문을 상위 초안으로 전달한다.
    const editor = props.readEditorRef?.current?.();
    if (editor) props.onCellChange?.(editor.rowId, editor.field, editor.value);
    gridApi.stopEditing();
    restoreIds.current = new Set(
      gridApi.getSelectedRows().map((row) => row.id),
    );
    setGridLocale({ language, mode: props.mode, state: gridApi.getState() });
  }, [
    language,
    gridApi,
    gridLocale.language,
    props.mode,
    props.readEditorRef,
    props.onCellChange,
  ]);
  const selection = useRef<GridRange | null>(null);
  const selectionFrame = useRef<number | null>(null);
  const previousSelection = useRef<GridRange | null>(null);
  const rowOrder = useRef<string | null>(null);
  const dragging = useRef(false);
  const reportedCellErrors =
    props.mode === "batch-edit" ? props.cellErrors : undefined;
  const cellErrors = useRef(reportedCellErrors);
  const findCellError = useCallback(
    (rowId?: string | null, field?: string | null) =>
      cellErrors.current?.find(
        (issue) => issue.rowId === rowId && issue.field === field,
      ),
    [],
  );
  useLayoutEffect(() => {
    const previous = cellErrors.current;
    cellErrors.current = reportedCellErrors;
    if (!gridApi || (!previous?.length && !reportedCellErrors?.length)) return;
    const ids = new Set(
      [...(previous ?? []), ...(reportedCellErrors ?? [])].map(
        (issue) => issue.rowId,
      ),
    );
    const rowNodes = Array.from(ids)
      .map((id) => gridApi.getRowNode(id))
      .filter((node) => node != null);
    if (rowNodes.length) gridApi.refreshCells({ rowNodes, force: true });
  }, [gridApi, reportedCellErrors]);
  const fillSeed = useRef<{ range: GridRange; values: string[][] } | null>(
    null,
  );
  const gridRoot = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const root = gridRoot.current;
    if (!root) return;
    const measure = () => setWide(root.clientWidth >= 640);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
  const freezeIdentity =
    props.mode === "browse" &&
    wide === true &&
    props.columns.some((column) => column.display === "person");
  const selectionColumnDef = useMemo(
    () => ({
      width: 40,
      minWidth: 40,
      maxWidth: 40,
      pinned: freezeIdentity ? ("left" as const) : null,
    }),
    [freezeIdentity],
  );
  const columns = useMemo<ColDef<TRow>[]>(
    () =>
      props.columns.map((column) => ({
        field: column.field as ColDef<TRow>["field"],
        colId: String(column.field),
        headerName: t(column.label),
        pinned: column.display === "person" && freezeIdentity ? "left" : null,
        editable:
          props.mode === "batch-edit" &&
          column.editable &&
          (column.editableForRow
            ? ({ data }) => Boolean(data && canEditGridCell(column, data.id))
            : true),
        headerClass: `gridHead--${column.kind}`,
        headerComponentParams:
          props.mode === "batch-edit" && column.editable
            ? { innerHeaderComponent: EditableHeading }
            : undefined,
        sortable: props.mode === "browse" && column.sortable !== false,
        valueFormatter:
          column.kind === "status"
            ? ({ value }) => t(employeeStatusLabel(value))
            : props.mode === "browse" && column.kind === "decimal"
              ? ({ value }) => formatDecimal(value)
              : undefined,
        cellRenderer:
          column.kind === "status"
            ? ({ value }: ICellRendererParams<TRow, string>) =>
                value ? <EmployeeStatusBadge status={value} /> : null
            : column.display === "person" && props.mode === "browse"
              ? PersonCell
              : undefined,
        cellRendererSelector:
          props.mode === "batch-edit"
            ? ({ data }) => {
                const issue = findCellError(data?.id, column.field);
                return issue
                  ? {
                      component: InvalidGridCell,
                      params: { message: t(issue.message), kind: column.kind },
                    }
                  : undefined;
              }
            : undefined,
        cellEditor: column.kind === "status" ? "agSelectCellEditor" : undefined,
        cellEditorParams:
          column.kind === "status"
            ? { values: ["ACTIVE", "LEAVE"] }
            : undefined,
        cellClass: `gridCell gridCell--${column.display ?? column.kind}`,
        cellClassRules: {
          "gridCell--invalid": ({ data }) =>
            !!findCellError(data?.id, column.field),
          "gridCell--selected": (params) => {
            if (!selection.current || params.node.rowIndex == null)
              return false;
            const bounds = rangeBounds(selection.current);
            const index = params.api
              .getAllDisplayedColumns()
              .filter((item) => item.getColDef().field)
              .findIndex(
                (item) => item.getColId() === params.column.getColId(),
              );
            return (
              params.node.rowIndex >= bounds.top &&
              params.node.rowIndex <= bounds.bottom &&
              index >= bounds.left &&
              index <= bounds.right
            );
          },
          "gridCell--rangeEnd": (params) => {
            if (
              props.mode !== "batch-edit" ||
              !selection.current ||
              params.node.rowIndex == null
            )
              return false;
            const bounds = rangeBounds(selection.current);
            const displayed = params.api
              .getAllDisplayedColumns()
              .filter((item) => item.getColDef().field);
            return (
              params.node.rowIndex === bounds.bottom &&
              displayed[bounds.right]?.getColId() === params.column.getColId()
            );
          },
        },
        minWidth:
          column.minWidth ??
          (props.mode === "browse"
            ? browseMinWidth[column.display ?? column.kind]
            : column.field === "email"
              ? 196
              : editMinWidth[column.display ?? column.kind]),
        initialWidth:
          column.display === "person"
            ? (column.minWidth ?? editMinWidth.person)
            : undefined,
        tooltipField: column.field as ColDef<TRow>["field"],
        flex:
          column.display === "person" || column.field === "orgName" ? 1.35 : 1,
      })),
    [props.columns, props.mode, findCellError, t, freezeIdentity],
  );
  const defaultColDef = useMemo<ColDef<TRow>>(
    () => ({ resizable: true, sortable: props.mode === "browse" }),
    [props.mode],
  );
  const selectOnRowClick = props.mode === "browse" && !!props.selectOnRowClick;
  const revision = props.mode === "browse" ? props.refreshRevision : undefined;
  const lastRevision = useRef(revision);
  useEffect(() => {
    if (lastRevision.current !== revision && gridApi && !gridApi.isDestroyed())
      gridApi.refreshInfiniteCache();
    lastRevision.current = revision;
  }, [gridApi, revision]);
  const rowSelection = useMemo(
    () => ({
      mode: props.singleSelection
        ? ("singleRow" as const)
        : ("multiRow" as const),
      checkboxes: true,
      ...(props.singleSelection ? {} : { headerCheckbox: false }),
      enableClickSelection: selectOnRowClick,
    }),
    [props.singleSelection, selectOnRowClick],
  );

  const onQueryPendingChange =
    props.mode === "browse" ? props.onQueryPendingChange : undefined;
  const onSelectionChanged = useCallback(() => {
    props.onSelectedIdsChange?.(
      gridApi?.getSelectedRows().map((row) => row.id) ?? [],
    );
  }, [gridApi, props.onSelectedIdsChange]);

  const onCellEditRequest = useCallback(
    (event: { data?: TRow; colDef: { field?: string }; newValue: unknown }) => {
      const field = event.colDef.field;
      if (event.data && field)
        props.onCellChange?.(event.data.id, field, event.newValue);
    },
    [props.onCellChange],
  );

  const displayedColumns = useCallback(
    () =>
      gridApi
        ?.getAllDisplayedColumns()
        .filter((column) =>
          props.columns.some((item) => item.field === column.getColDef().field),
        ) ?? [],
    [gridApi, props.columns],
  );

  function setRange(next: GridRange | null) {
    if (!gridApi) return;
    const bounds = next && rangeBounds(next);
    if (
      bounds &&
      (bounds.bottom - bounds.top + 1) * (bounds.right - bounds.left + 1) > 1000
    )
      return;
    if (selectionFrame.current === null)
      previousSelection.current = selection.current;
    selection.current = next;
    if (selectionFrame.current !== null) return;
    selectionFrame.current = window.requestAnimationFrame(() => {
      selectionFrame.current = null;
      const rows = new Set<number>();
      for (const range of [previousSelection.current, selection.current]) {
        if (!range) continue;
        const { top, bottom } = rangeBounds(range);
        for (let index = top; index <= bottom; index++) rows.add(index);
      }
      const rowNodes = [...rows]
        .map((index) => gridApi.getDisplayedRowAtIndex(index))
        .filter((row) => row != null);
      if (rowNodes.length) gridApi.refreshCells({ rowNodes, force: true });
    });
  }

  function selectedTable(range = selection.current): string[][] {
    if (!range || !gridApi) throw new Error("복사할 셀을 선택하세요.");
    const { top, bottom, left, right } = rangeBounds(range);
    const visible = displayedColumns();
    const table: string[][] = [];
    for (let rowIndex = top; rowIndex <= bottom; rowIndex++) {
      const row = gridApi.getDisplayedRowAtIndex(rowIndex)?.data;
      if (!row) throw new Error("아직 불러오지 않은 행은 복사할 수 없습니다.");
      table.push(
        visible.slice(left, right + 1).map((column) => {
          const field = column.getColDef().field ?? "";
          const value = (row as Record<string, unknown>)[field];
          if (
            props.columns.find((item) => item.field === field)?.kind ===
            "status"
          )
            return employeeStatusLabel(value);
          return String(value ?? "");
        }),
      );
    }
    return table;
  }

  function applyCells(
    targets: { row: number; column: number; value: string }[],
  ) {
    if (props.mode !== "batch-edit" || props.loading)
      throw new Error("지금은 붙여넣을 수 없습니다.");
    const visible = displayedColumns();
    const changes: GridCellChange[] = targets.map(({ row, column, value }) => {
      const data = gridApi?.getDisplayedRowAtIndex(row)?.data;
      const field = visible[column]?.getColDef().field;
      if (
        !data ||
        !field ||
        !canEditGridCell(
          props.columns.find((item) => item.field === field),
          data.id,
        )
      )
        throw new Error(
          "편집할 수 없는 셀이 포함돼 있습니다. 변경하지 않았습니다.",
        );
      return { rowId: data.id, field, value };
    });
    props.onCellsChange(changes);
    props.onGridMessage?.(
      `${changes.length}개 셀을 초안에 반영했습니다. 저장하면 확정됩니다.`,
      false,
    );
  }

  function dataColumnIndex(id: string | null | undefined) {
    return displayedColumns().findIndex((column) => column.getColId() === id);
  }

  function clipboardRange(event: ClipboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (target.closest("input,textarea,select,[contenteditable=true]"))
      return null;
    const cell = target.closest(".ag-cell");
    return cell && dataColumnIndex(cell.getAttribute("col-id")) >= 0
      ? selection.current
      : null;
  }

  function onCopy(event: ClipboardEvent<HTMLDivElement>) {
    if (!clipboardRange(event)) return;
    try {
      const text = serializeGridClipboard(selectedTable());
      event.preventDefault();
      event.clipboardData.setData("text/plain", text);
      props.onGridMessage?.("선택한 셀을 복사했습니다.", false);
    } catch (error) {
      event.preventDefault();
      props.onGridMessage?.(
        error instanceof Error ? error.message : "복사하지 못했습니다.",
        true,
      );
    }
  }

  function onPaste(event: ClipboardEvent<HTMLDivElement>) {
    const range = clipboardRange(event);
    if (!range) return;
    event.preventDefault();
    try {
      const table = parseGridClipboard(
        event.clipboardData.getData("text/plain"),
      );
      const { top, bottom, left, right } = rangeBounds(range);
      const height = bottom - top + 1;
      const width = right - left + 1;
      const scalar = table.length === 1 && table[0].length === 1;
      if (
        !scalar &&
        (height !== 1 || width !== 1) &&
        (table.length !== height || table[0].length !== width)
      )
        throw new Error("복사한 데이터와 선택 범위의 크기가 다릅니다.");
      const rowCount = scalar ? height : table.length;
      const columnCount = scalar ? width : table[0].length;
      if (
        top + rowCount > (gridApi?.getDisplayedRowCount() ?? 0) ||
        left + columnCount > displayedColumns().length
      )
        throw new Error("붙여넣을 범위가 현재 행이나 열을 벗어납니다.");
      const targets = Array.from({ length: rowCount }, (_, row) =>
        Array.from({ length: columnCount }, (_, column) => ({
          row: top + row,
          column: left + column,
          value: scalar ? table[0][0] : table[row][column],
        })),
      ).flat();
      applyCells(targets);
    } catch (error) {
      props.onGridMessage?.(
        error instanceof Error ? error.message : "붙여넣지 못했습니다.",
        true,
      );
    }
  }

  function onCellMouseDown(event: CellMouseDownEvent<TRow>) {
    const mouse = event.event as MouseEvent | undefined;
    if (
      !mouse ||
      mouse.button !== 0 ||
      event.rowIndex == null ||
      event.node.rowPinned
    )
      return;
    const column = dataColumnIndex(event.column.getColId());
    if (column < 0) return setRange(null);
    if (
      (mouse.target as HTMLElement).closest(
        "input,button,select,textarea,[contenteditable=true]",
      )
    )
      return;
    const point = { row: event.rowIndex, column };
    const old = selection.current;
    if (props.mode === "batch-edit" && old && !props.loading) {
      const bounds = rangeBounds(old);
      const cell = (mouse.target as HTMLElement).closest(".ag-cell");
      const rect = cell?.getBoundingClientRect();
      if (
        rect &&
        point.row === bounds.bottom &&
        point.column === bounds.right &&
        mouse.clientX >= rect.right - 12 &&
        mouse.clientY >= rect.bottom - 12
      ) {
        try {
          fillSeed.current = { range: old, values: selectedTable(old) };
          dragging.current = true;
          return;
        } catch (error) {
          props.onGridMessage?.(
            error instanceof Error
              ? error.message
              : "자동 채우기를 시작하지 못했습니다.",
            true,
          );
        }
      }
    }
    setRange({ start: mouse.shiftKey && old ? old.start : point, end: point });
    dragging.current = true;
  }

  function onCellMouseOver(event: CellMouseOverEvent<TRow>) {
    const mouse = event.event as MouseEvent | undefined;
    if (
      !dragging.current ||
      mouse?.buttons !== 1 ||
      !selection.current ||
      event.rowIndex == null
    )
      return;
    const column = dataColumnIndex(event.column.getColId());
    if (column < 0) return;
    const seed = fillSeed.current;
    if (seed) {
      const { top, bottom, left, right } = rangeBounds(seed.range);
      if (event.rowIndex > bottom && column >= left && column <= right)
        setRange({
          start: { row: top, column: left },
          end: { row: event.rowIndex, column: right },
        });
      else if (
        column > right &&
        event.rowIndex >= top &&
        event.rowIndex <= bottom
      )
        setRange({
          start: { row: top, column: left },
          end: { row: bottom, column },
        });
      return;
    }
    setRange({ ...selection.current, end: { row: event.rowIndex, column } });
  }

  function onCellFocused(event: CellFocusedEvent<TRow>) {
    if (dragging.current || event.rowIndex == null) return;
    const columnId =
      typeof event.column === "string"
        ? event.column
        : event.column?.getColId();
    const column = dataColumnIndex(columnId);
    if (column < 0) return setRange(null);
    const point = { row: event.rowIndex, column };
    setRange({ start: point, end: point });
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (props.mode !== "batch-edit" || !(event.ctrlKey || event.metaKey))
      return;
    if (
      (event.target as HTMLElement).closest(
        "input,textarea,select,[contenteditable=true]",
      )
    )
      return;
    const key = event.key.toLowerCase();
    if (key !== "z" && key !== "y") return;
    event.preventDefault();
    if (key === "y" || event.shiftKey) props.onRedo();
    else props.onUndo();
  }

  const releaseRef = useRef<() => void>(() => {});
  releaseRef.current = () => {
    dragging.current = false;
    const seed = fillSeed.current;
    fillSeed.current = null;
    if (!seed || !selection.current) return;
    const before = rangeBounds(seed.range);
    const after = rangeBounds(selection.current);
    const visible = displayedColumns();
    const targets: { row: number; column: number; value: string }[] = [];
    try {
      if (
        after.bottom > before.bottom &&
        after.left === before.left &&
        after.right === before.right
      ) {
        for (let column = before.left; column <= before.right; column++) {
          const field = visible[column]?.getColDef().field;
          const kind = props.columns.find((item) => item.field === field)?.kind;
          if (!kind) throw new Error("자동 채우기 열을 확인할 수 없습니다.");
          const values = seed.values.map((row) => row[column - before.left]);
          for (let row = before.bottom + 1; row <= after.bottom; row++)
            targets.push({
              row,
              column,
              value: fillGridSeries(values, row - before.top, kind),
            });
        }
      } else if (
        after.right > before.right &&
        after.top === before.top &&
        after.bottom === before.bottom
      ) {
        const kinds = visible
          .slice(before.left, after.right + 1)
          .map(
            (column) =>
              props.columns.find(
                (item) => item.field === column.getColDef().field,
              )?.kind,
          );
        if (kinds.some((kind) => kind !== kinds[0]))
          throw new Error(
            "서로 다른 종류의 열은 가로로 자동 채울 수 없습니다.",
          );
        for (let row = before.top; row <= before.bottom; row++) {
          const values = seed.values[row - before.top];
          for (let column = before.right + 1; column <= after.right; column++)
            targets.push({
              row,
              column,
              value: fillGridSeries(values, column - before.left, kinds[0]!),
            });
        }
      }
      if (targets.length) applyCells(targets);
    } catch (error) {
      props.onGridMessage?.(
        error instanceof Error ? error.message : "자동 채우기에 실패했습니다.",
        true,
      );
      setRange(seed.range);
    }
  };

  useEffect(() => {
    const release = () => releaseRef.current();
    window.addEventListener("mouseup", release);
    return () => {
      window.removeEventListener("mouseup", release);
      if (selectionFrame.current !== null)
        window.cancelAnimationFrame(selectionFrame.current);
    };
  }, []);

  useEffect(() => {
    if (!loadRows || !gridApi) return;

    let active = true;
    let pending = 0;
    const datasource: IDatasource = {
      getRows: (request) => {
        const sort = request.sortModel.map(({ colId, sort }) => ({
          field: colId,
          direction: sort,
        }));
        pending++;
        onQueryPendingChange?.(true);
        void loadRows(request.startRow, request.endRow, sort)
          .then(({ rows, total }) => {
            if (!active) return;
            request.successCallback(rows, total);
            for (const row of rows) {
              if (restoreIds.current.delete(row.id))
                gridApi.getRowNode(row.id)?.setSelected(true);
            }
          })
          .catch(() => {
            if (active) request.failCallback();
          })
          .finally(() => {
            pending--;
            if (active && pending === 0) onQueryPendingChange?.(false);
          });
      },
    };
    gridApi.setGridOption("datasource", datasource);
    return () => {
      active = false;
      onQueryPendingChange?.(false);
    };
  }, [gridApi, loadRows, onQueryPendingChange]);

  useEffect(() => {
    if (!gridApi || !props.focusTarget) return;
    const node = gridApi.getRowNode(props.focusTarget.rowId);
    if (node?.rowIndex == null) return;
    gridApi.ensureNodeVisible(node);
    gridApi.ensureColumnVisible(props.focusTarget.field ?? "employeeNo");
    gridApi.setFocusedCell(
      node.rowIndex,
      props.focusTarget.field ?? "employeeNo",
    );
  }, [gridApi, props.focusTarget]);

  useEffect(() => {
    const ref = props.commitEditingRef;
    if (!ref) return;
    ref.current = () => gridApi?.stopEditing();
    return () => {
      ref.current = null;
    };
  }, [gridApi, props.commitEditingRef]);

  useLayoutEffect(() => {
    const ref = props.readEditorRef;
    if (!ref || !gridApi) return;
    ref.current = () => {
      if (gridApi.isDestroyed()) return null;
      const cell = gridApi.getEditingCells()[0];
      if (!cell) return null;
      const row = gridApi.getDisplayedRowAtIndex(cell.rowIndex);
      const [editor] = gridApi.getCellEditorInstances();
      if (!row?.data || !editor) return null;
      const rowId = row.data.id;
      return {
        rowId,
        field: cell.colId,
        value: editor.getValue(),
        resume() {
          requestAnimationFrame(() => {
            if (gridApi.isDestroyed()) return;
            const index = gridApi.getRowNode(rowId)?.rowIndex;
            if (index == null) return;
            const root = gridRoot.current;
            if (!root) return;
            const selector = `[row-id="${CSS.escape(rowId)}"] [col-id="${CSS.escape(cell.colId)}"].ag-cell-inline-editing :is(input, textarea, select, [tabindex='0'])`;
            // 확인창을 닫은 뒤 그리드가 실제 편집기를 붙이는 시점에 포커스를 복원한다.
            const focusEditor = () => {
              const input = root.querySelector<HTMLElement>(selector);
              if (!input || input.closest("[inert]")) return;
              input.focus({ preventScroll: true });
              if (document.activeElement === input) stop();
            };
            const observer = new MutationObserver(focusEditor);
            const timeout = window.setTimeout(stop, 1500);
            function stop() {
              observer.disconnect();
              window.clearTimeout(timeout);
            }
            observer.observe(root, {
              childList: true,
              subtree: true,
              attributes: true,
              attributeFilter: ["class", "tabindex"],
            });
            gridApi.setFocusedCell(index, cell.colId);
            gridApi.startEditingCell({ rowIndex: index, colKey: cell.colId });
            requestAnimationFrame(focusEditor);
          });
        },
      };
    };
    return () => {
      ref.current = null;
    };
  }, [gridApi, props.readEditorRef]);

  const rowData =
    props.mode === "batch-edit" ? props.rows.slice(0, 100) : undefined;

  return (
    <div
      ref={gridRoot}
      className="employeeGrid"
      onFocusCapture={({ target }) => {
        const cell = target.closest('[role="gridcell"]');
        if (!cell || target === cell) return;
        const issue = findCellError(
          cell.closest("[row-id]")?.getAttribute("row-id"),
          cell.getAttribute("col-id"),
        );
        if (issue)
          target.setAttribute(
            "aria-description",
            `저장 오류: ${issue.message}`,
          );
      }}
      onCopyCapture={onCopy}
      onPasteCapture={onPaste}
      onKeyDownCapture={onKeyDown}
    >
      {wide !== null && (
        <AgGridReact<TRow>
          key={props.mode + gridLocale.language}
          initialState={
            gridLocale.mode === props.mode ? gridLocale.state : undefined
          }
          theme={employeeGridTheme}
          columnDefs={columns}
          defaultColDef={defaultColDef}
          rowModelType={props.mode === "browse" ? "infinite" : "clientSide"}
          rowData={rowData}
          pagination={props.mode === "browse" && Boolean(props.pageSize)}
          paginationPageSize={
            props.mode === "browse" ? props.pageSize : undefined
          }
          paginationPageSizeSelector={false}
          localeText={
            gridLocale.language === "en"
              ? undefined
              : {
                  page: "페이지",
                  of: "/",
                  to: "~",
                  firstPage: "첫 페이지",
                  previousPage: "이전 페이지",
                  nextPage: "다음 페이지",
                  lastPage: "마지막 페이지",
                  pageLastRowUnknown: "계산 중",
                  loadingOoo: "조회 중",
                  noRowsToShow: "조회 결과가 없습니다.",
                }
          }
          cacheBlockSize={100}
          maxBlocksInCache={5}
          infiniteInitialRowCount={
            props.mode === "browse" &&
            props.pageSize &&
            gridLocale.mode === "browse" &&
            gridLocale.state?.pagination
              ? ((gridLocale.state.pagination.page ?? 0) + 1) * props.pageSize
              : 1
          }
          getRowId={({ data }) => data.id}
          selectionColumnDef={selectionColumnDef}
          rowSelection={props.onSelectedIdsChange ? rowSelection : undefined}
          onGridReady={({ api }) => setGridApi(api)}
          onSelectionChanged={onSelectionChanged}
          onCellEditRequest={onCellEditRequest}
          onCellMouseDown={onCellMouseDown}
          onCellMouseOver={onCellMouseOver}
          onCellFocused={onCellFocused}
          onSortChanged={() => setRange(null)}
          onRowDataUpdated={() => {
            if (props.mode !== "batch-edit") return;
            const ids = props.rows.map((row) => row.id).join("|");
            if (rowOrder.current !== null && rowOrder.current !== ids) {
              fillSeed.current = null;
              setRange(null);
            }
            rowOrder.current = ids;
          }}
          onCellEditingStarted={() => props.onEditingChanged?.(true)}
          onCellEditingStopped={() => props.onEditingChanged?.(false)}
          readOnlyEdit
          singleClickEdit={false}
          cellSelection={false}
          suppressClipboardPaste
          loading={props.loading}
          overlayNoRowsTemplate={t("<span>조회 결과가 없습니다.</span>")}
        />
      )}
    </div>
  );
}
