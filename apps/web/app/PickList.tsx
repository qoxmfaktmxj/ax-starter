"use client";

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { DataGrid, type GridColumn } from "@/packages/grid/DataGrid";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { TextField } from "@/packages/ui/workspace/Workspace";

type Row = { id: string } & Record<string, string>;

/**
 * 하나를 고르는 목록. at이 바뀌면 고른 행과 쪽을 지키면서 새 값만 채운다.
 * 찾기는 보이는 열의 글자로 줄인다. 고른 행이 가려져도 선택은 그대로다.
 */
export function PickList({
  label,
  columns,
  rows,
  at,
  select,
}: {
  label: string;
  columns: GridColumn[];
  rows: Row[];
  at: number;
  select: (id: string) => void;
}) {
  const { t } = useLanguage();
  // typed는 글자를 칠 때마다 늘어 표가 at과 함께 새 결과를 읽게 한다.
  const [{ word, typed }, setFind] = useState({ word: "", typed: 0 });
  const wanted = word.trim().toLowerCase();
  const found = rows.filter((row) =>
    columns.some(({ field }) => row[field].toLowerCase().includes(wanted)),
  );
  const current = useRef(found);
  useLayoutEffect(() => {
    current.current = found;
  });
  const loadRows = useCallback(
    async (start: number, end: number) => ({
      rows: current.current.slice(start, end),
      total: current.current.length,
    }),
    [],
  );
  return (
    <>
      <div className="pickFind">
        <TextField
          label="목록에서 찾기"
          type="search"
          autoComplete="off"
          value={word}
          onChange={(event) =>
            setFind({ word: event.target.value, typed: typed + 1 })
          }
        />
      </div>
      <div
        className="workspaceGridArea manufacturingGrid"
        style={
          {
            "--table-rows": Math.min(Math.max(rows.length, 3), 10),
          } as CSSProperties
        }
      >
        <DataGrid
          mode="browse"
          label={t(label)}
          columns={columns}
          loadRows={loadRows}
          refreshRevision={at + typed}
          pageSize={10}
          singleSelection
          selectOnRowClick
          onSelectedIdsChange={(ids) => select(ids[0] ?? "")}
        />
      </div>
    </>
  );
}
