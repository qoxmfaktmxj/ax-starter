import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { DataGrid, type GridCellChange, type GridColumn } from "./DataGrid";

type Row = {
  id: string;
  name: string;
  employeeNo: string;
  org: string;
  status: string;
  hiredOn: string;
  salary: string;
};

// 가상 데이터. 실제 사원 정보가 아니다.
const names = ["홍길동", "김철수", "이영희", "박민수", "최지우", "정하나"];
const orgs = ["경영지원", "영업", "생산", "연구"];
const rows: Row[] = Array.from({ length: 43 }, (_, index) => ({
  id: String(index + 1),
  name: names[index % names.length],
  employeeNo: "E" + String(2026001 + index),
  org: orgs[index % orgs.length],
  status: index % 7 === 3 ? "LEAVE" : "ACTIVE",
  hiredOn: `20${String(10 + (index % 16)).padStart(2, "0")}-03-02`,
  salary: String(3000000 + index * 125000) + ".00",
}));

const columns: GridColumn[] = [
  {
    field: "name",
    label: "이름",
    kind: "text",
    display: "person",
    editable: true,
  },
  {
    field: "employeeNo",
    label: "사번",
    kind: "text",
    display: "identifier",
    editable: false,
  },
  { field: "org", label: "조직", kind: "text", editable: true },
  { field: "status", label: "상태", kind: "status", editable: false },
  { field: "hiredOn", label: "입사일", kind: "date", editable: true },
  { field: "salary", label: "기본급", kind: "decimal", editable: false },
];

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const page = (source: Row[]) => async (startRow: number, endRow: number) => {
  await wait(250);
  return { rows: source.slice(startRow, endRow), total: source.length };
};
const loadAll = page(rows);
const loadNone = page([]);
async function loadFailure(): Promise<{ rows: Row[]; total: number }> {
  await wait(250);
  throw new Error("예시 오류");
}

/** AG Grid 타입은 어댑터 안에만 있다. 화면은 columns와 loadRows 또는 rows만 넘긴다. */
const meta = {
  title: "컴포넌트/DataGrid",
  decorators: [
    (Story) => (
      <section className="workspaceTablePanel">
        <div className="workspaceGridArea" style={{ height: 420 }}>
          <Story />
        </div>
      </section>
    ),
  ],
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const 조회: Story = {
  render: () => (
    <DataGrid
      mode="browse"
      label="사원 목록"
      columns={columns}
      pageSize={10}
      loadRows={loadAll}
    />
  ),
};
export const 조회결과없음: Story = {
  render: () => (
    <DataGrid
      mode="browse"
      label="사원 목록"
      columns={columns}
      pageSize={10}
      loadRows={loadNone}
    />
  ),
};
export const 조회실패: Story = {
  render: () => (
    <DataGrid
      mode="browse"
      label="사원 목록"
      columns={columns}
      pageSize={10}
      loadRows={loadFailure}
    />
  ),
};

function BatchEdit({ withError = false }: { withError?: boolean }) {
  const [draft, setDraft] = useState(rows.slice(0, 12));
  const [selected, setSelected] = useState<string[]>([]);
  const apply = (
    changes: (Omit<GridCellChange, "value"> & { value: unknown })[],
  ) =>
    setDraft((current) =>
      current.map((row) =>
        changes
          .filter((change) => change.rowId === row.id)
          .reduce(
            (next, change) => ({ ...next, [change.field]: change.value }),
            row,
          ),
      ),
    );
  return (
    <div
      style={{
        display: "grid",
        height: "100%",
        gridTemplateRows: "auto minmax(0, 1fr)",
      }}
    >
      <div role="status">선택 {selected.length}건</div>
      <DataGrid
        mode="batch-edit"
        onSelectedIdsChange={setSelected}
        label="사원 일괄편집"
        columns={columns}
        rows={draft}
        cellErrors={
          withError
            ? [
                {
                  rowId: "2",
                  field: "hiredOn",
                  message: "입사일 형식이 맞지 않습니다.",
                },
              ]
            : undefined
        }
        onCellChange={(rowId, field, value) => apply([{ rowId, field, value }])}
        onCellsChange={apply}
        onUndo={() => {}}
        onRedo={() => {}}
      />
    </div>
  );
}

/** 데이터 셀에서 붙여넣기와 채우기를 확인한다. 행 선택 칸에서는 이전 셀이 바뀌지 않는다. */
export const 일괄편집: Story = { render: () => <BatchEdit /> };
export const 셀오류: Story = { render: () => <BatchEdit withError /> };
