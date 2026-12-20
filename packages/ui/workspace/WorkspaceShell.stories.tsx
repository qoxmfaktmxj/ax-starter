import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState, type ComponentProps } from "react";
import { SelectField } from "./SelectField";
import {
  ActionButton,
  GridLayout,
  GridPanel,
  SearchPanel,
  TextField,
  WorkspaceShell,
  type WorkspaceMenuItem,
} from "./Workspace";

const menu: WorkspaceMenuItem[] = [
  {
    label: "사원관리",
    icon: "people",
    href: "/employees",
    group: "HR",
    active: true,
  },
  { label: "조직관리", icon: "list", href: "/organization", group: "HR" },
  { label: "발주", icon: "orders", href: "/purchasing", group: "ERP" },
  { label: "내 결재함", icon: "inbox", href: "/approvals", group: "결재" },
  { label: "메일", icon: "mail", href: "/mail", group: "소통" },
  { label: "감사 기록", icon: "audit", href: "/audit", group: "관리" },
  { label: "디자인 시스템", icon: "layout", href: "/design-system" },
];

/**
 * 메뉴 A(왼쪽)와 B(상단). 1080px 이하에서는 두 배치 모두 업무 메뉴 버튼으로 바뀐다.
 * 메뉴 링크와 로그아웃은 예시이며 이동하지 않는다.
 */
const meta = {
  title: "화면 템플릿/WorkspaceShell",
  component: WorkspaceShell,
  parameters: { layout: "fullscreen" },
  args: {
    layout: "side",
    menu,
    scopeLabel: "전체 조직",
    onNavigate: () => {},
    onHome: () => {},
    onSignOut: () => {},
    children: null,
  },
  argTypes: {
    ledger: { control: false },
    layout: { control: "inline-radio", options: ["side", "top"] },
    children: { control: false },
    menu: { control: false },
  },
  render: (args) => (
    <WorkspaceShell {...args}>
      <div className="workspaceMain">
        <header className="workspaceHeader">
          <div>
            <h1>사원관리</h1>
            <span className="resultCount">조회 0건</span>
          </div>
          <div className="workspaceActions">
            <ActionButton>편집 모드</ActionButton>
            <ActionButton primary>사원 추가</ActionButton>
          </div>
        </header>
        <GridLayout>
          <GridPanel title="사원 목록">
            <SearchPanel aria-label="사원 검색">
              <TextField label="사번" placeholder="사번 입력" />
              <TextField label="이름" placeholder="이름 입력" />
            </SearchPanel>
            <p className="workEmpty">조건에 맞는 사원이 없습니다.</p>
          </GridPanel>
        </GridLayout>
      </div>
    </WorkspaceShell>
  ),
} satisfies Meta<typeof WorkspaceShell>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 메뉴A왼쪽: Story = {};
export const 메뉴B상단: Story = { args: { layout: "top" } };

const employees = [
  { code: "AX-001", name: "김하늘", organization: "인사팀" },
  { code: "AX-002", name: "박지수", organization: "재무팀" },
];

function LedgerExample(args: ComponentProps<typeof WorkspaceShell>) {
  const [rows, setRows] = useState(employees);
  return (
    <WorkspaceShell {...args}>
      <section className="workspaceMain">
        <header className="workspaceHeader">
          <h1>사원관리</h1>
        </header>
        <GridPanel title="사원 목록">
          <SearchPanel
            aria-label="사원 검색"
            onReset={() => setRows(employees)}
            onSubmit={(event) => {
              event.preventDefault();
              const search = new FormData(event.currentTarget);
              const code = String(search.get("employeeNo") ?? "")
                .trim()
                .toUpperCase();
              const organization = search.get("organization");
              setRows(
                employees.filter(
                  (row) =>
                    row.code.includes(code) &&
                    (!organization || row.organization === organization),
                ),
              );
            }}
          >
            <TextField name="employeeNo" label="사번" placeholder="사번 입력" />
            <SelectField
              name="organization"
              label="조직"
              options={employees.map(({ organization }) => ({
                id: organization,
                label: organization,
              }))}
              optional="전체 조직"
            />
            <ActionButton type="reset">초기화</ActionButton>
          </SearchPanel>
          {rows.length ? (
            <table aria-label="사원 목록">
              <thead>
                <tr>
                  <th scope="col">사번</th>
                  <th scope="col">이름</th>
                  <th scope="col">조직</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.code}>
                    <td>{row.code}</td>
                    <td>{row.name}</td>
                    <td>{row.organization}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="workEmpty" role="status">
              조건에 맞는 사원이 없습니다.
            </p>
          )}
        </GridPanel>
      </section>
    </WorkspaceShell>
  );
}

export const 업무장부: Story = {
  render: (args) => <LedgerExample {...args} />,
};
