"use client";
import { useCallback, useId, type ReactNode } from "react";
import { DataGrid, type GridColumn } from "@/packages/grid/DataGrid";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { GridPanel } from "@/packages/ui/workspace/Workspace";

type Option = { id: string; label: string };
export function SelectField({
  label,
  name,
  options,
  value,
  onChange,
  disabled,
  optional,
}: {
  label: string;
  name?: string;
  options: Option[];
  value?: string;
  onChange?: (value: string) => void;
  disabled?: boolean;
  optional?: string;
}) {
  const { t } = useLanguage();
  const id = useId();
  return (
    <label htmlFor={id} className="workField">
      {t(label)}
      <select
        id={id}
        name={name}
        required={!optional}
        value={value}
        defaultValue={value === undefined ? "" : undefined}
        disabled={disabled}
        onChange={onChange && ((event) => onChange(event.target.value))}
      >
        <option value="" disabled={!optional}>
          {t(optional ?? "선택")}
        </option>
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Table({
  title,
  columns,
  rows,
  children,
}: {
  title: string;
  columns: GridColumn[];
  rows: { id: string }[];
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
        <div className="workspaceGridArea manufacturingGrid">
          <DataGrid
            mode="browse"
            label={t(title)}
            columns={columns}
            loadRows={loadRows}
            pageSize={10}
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
