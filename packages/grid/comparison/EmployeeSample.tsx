import { useCallback, useState } from "react";
import { Combobox } from "@base-ui/react/combobox";
import { useLanguage } from "../../ui/i18n/LanguageProvider";
import { WorkspaceIcon } from "../../ui/workspace/WorkspaceIcon";
import { DataGrid, type GridColumn, type GridSort } from "../DataGrid";

export const units = [
  { team: "인사기획팀", division: "경영지원본부" },
  { team: "재무회계팀", division: "경영지원본부" },
  { team: "경영전략팀", division: "경영지원본부" },
  { team: "국내영업팀", division: "사업본부" },
  { team: "해외영업팀", division: "사업본부" },
  { team: "플랫폼개발팀", division: "기술본부" },
  { team: "정보보안팀", division: "기술본부" },
];
export type Unit = (typeof units)[number];
export type Assignment = { unit: Unit; position: string };
const path = (org: Unit) => org.division + " / " + org.team;

export function OrgCombo({
  unit,
  change,
  disabled,
  variant,
}: {
  unit: Unit;
  change: (org: Unit) => void;
  disabled: boolean;
  variant: string;
}) {
  const { t, language } = useLanguage();
  const en = language === "en";
  return (
    <Combobox.Root
      items={units}
      value={unit}
      disabled={disabled}
      itemToStringLabel={path}
      onValueChange={(value) => {
        if (value) change(value);
      }}
    >
      <Combobox.Label className="sampleLabel">{t("조직")}</Combobox.Label>
      <Combobox.Trigger className="sampleTrigger">
        {variant === "org" && <WorkspaceIcon name="people" />}
        <span>{unit.team}</span>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path
            d="m4 6 4 4 4-4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </Combobox.Trigger>
      <Combobox.Portal>
        <Combobox.Positioner sideOffset={5} className="samplePositioner">
          <Combobox.Popup className="sampleOptions" data-design={variant}>
            <div className="sampleFind">
              <WorkspaceIcon name="search" />
              <Combobox.Input
                aria-label={en ? "Search teams" : "조직 검색"}
                placeholder={
                  en ? "Search teams and divisions" : "본부 또는 팀 검색"
                }
              />
            </div>
            <Combobox.Empty>
              {en ? "No matches" : "검색 결과가 없습니다."}
            </Combobox.Empty>
            <Combobox.List>
              {(org: Unit) => (
                <Combobox.Item
                  className="sampleOption"
                  key={org.team}
                  value={org}
                >
                  <span>{org.team}</span>
                  <small>{org.division}</small>
                  <Combobox.ItemIndicator>✓</Combobox.ItemIndicator>
                </Combobox.Item>
              )}
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}

const names = [
  "김서현",
  "이준호",
  "박지민",
  "한수빈",
  "정유진",
  "강지원",
  "배민재",
  "최윤아",
  "유정민",
  "진수현",
  "서하늘",
  "오시우",
];
const employees = names.map((name, i) => ({
  id: "E" + (1024 + i),
  name,
  orgName: units[i % units.length].team,
  position: ["대리", "과장", "부장", "사원"][i % 4],
  status: i % 5 === 1 ? "LEAVE" : "ACTIVE",
  salary:
    i === 2 ? "9999999999999999.99" : String(3750000 + i * 127500) + ".00",
}));
const columns: GridColumn[] = [
  {
    field: "name",
    label: "이름",
    kind: "text",
    display: "person",
    minWidth: 96,
    editable: false,
  },
  {
    field: "orgName",
    label: "조직",
    kind: "text",
    minWidth: 106,
    editable: false,
  },
  {
    field: "position",
    label: "직책",
    kind: "text",
    minWidth: 70,
    editable: false,
  },
  {
    field: "status",
    label: "상태",
    kind: "status",
    minWidth: 80,
    editable: false,
  },
];
const fullColumns: GridColumn[] = [
  ...columns,
  {
    field: "id",
    label: "사번",
    kind: "text",
    display: "identifier",
    minWidth: 120,
    editable: false,
  },
  {
    field: "salary",
    label: "월급",
    kind: "decimal",
    minWidth: 214,
    editable: false,
  },
];

export function SampleGrid({
  saved,
  expanded,
  label,
}: {
  saved: Assignment;
  expanded: boolean;
  label: string;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const { language } = useLanguage();
  const loadRows = useCallback(
    async (start: number, end: number, sort: GridSort[]) => {
      const rows = employees.slice(0, expanded ? employees.length : 2);
      rows[0] = {
        ...rows[0],
        orgName: saved.unit.team,
        position: saved.position,
      };
      rows.sort((a, b) => {
        for (const { field, direction } of sort) {
          const key = field as keyof typeof a;
          const delta = a[key].localeCompare(b[key], "ko", { numeric: true });
          if (delta) return direction === "asc" ? delta : -delta;
        }
        return 0;
      });
      return { rows: rows.slice(start, end), total: rows.length };
    },
    [expanded, saved],
  );
  return (
    <>
      {expanded && (
        <h3>
          {language === "en" ? "Saved employees" : "저장된 사원 목록"}{" "}
          <small>
            {language === "en"
              ? employees.length + " employees"
              : "전체 " + employees.length + "명"}
          </small>{" "}
          <small role="status">
            {selected.length > 0 &&
              (language === "en"
                ? selected.length + " selected"
                : "선택 " + selected.length + "명")}
          </small>
        </h3>
      )}
      <DataGrid
        onSelectedIdsChange={expanded ? setSelected : undefined}
        label={label}
        mode="browse"
        columns={expanded ? fullColumns : columns}
        loadRows={loadRows}
        pageSize={expanded ? 6 : undefined}
        selectOnRowClick
      />
    </>
  );
}
