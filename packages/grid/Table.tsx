"use client";
import { useCallback, type CSSProperties, type ReactNode } from "react";
import { DataGrid, type GridColumn } from "./DataGrid";
import { useLanguage } from "../ui/i18n/LanguageProvider";
import { GridPanel } from "../ui/workspace/Workspace";

/** 이미 받은 행을 기본 10행씩 보여주는 읽기 전용 표. 서버 페이징이나 편집이 필요하면 DataGrid를 직접 쓴다. */
export function Table({
  title,
  columns,
  rows,
  pageSize = 10,
  children,
}: {
  title: string;
  columns: GridColumn[];
  rows: { id: string }[];
  pageSize?: number;
  children?: ReactNode;
}) {
  const { t } = useLanguage();
  const loadRows = useCallback(
    async (start: number, end: number) => ({
      rows: rows.slice(start, end),
      total: rows.length,
    }),
    [rows],
  );
  return (
    <GridPanel title={title}>
      {rows.length ? (
        <div
          className="workspaceGridArea manufacturingGrid"
          style={
            { "--table-rows": Math.min(rows.length, pageSize) } as CSSProperties
          }
        >
          <DataGrid
            mode="browse"
            label={t(title)}
            columns={columns}
            loadRows={loadRows}
            pageSize={pageSize}
          />
        </div>
      ) : (
        <p className="manufacturingEmpty">{t("조회 결과가 없습니다.")}</p>
      )}
      {children}
    </GridPanel>
  );
}

export function column(field: string, label: string): GridColumn {
  return { field, label, kind: "text", editable: false, sortable: false };
}
