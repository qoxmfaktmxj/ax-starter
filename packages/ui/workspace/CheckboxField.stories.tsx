import type { Meta, StoryObj } from "@storybook/react-vite";
import { CheckboxField } from "./CheckboxField";
import { SearchPanel, TextField } from "./Workspace";
import "./page.css";

const meta = {
  title: "컴포넌트/CheckboxField",
  component: CheckboxField,
  args: { label: "휴직자 포함" },
} satisfies Meta<typeof CheckboxField>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 기본: Story = {};
export const 선택됨: Story = { args: { defaultChecked: true } };
export const 비활성: Story = { args: { disabled: true, defaultChecked: true } };

// 담는 곳이 입력의 기본값을 정해도 체크박스 모양은 같아야 한다.
export const 담는곳별: Story = {
  render: (args) => (
    <div style={{ display: "grid", gap: 24, maxWidth: 560 }}>
      <SearchPanel aria-label="조회 조건" onSubmit={(e) => e.preventDefault()}>
        <TextField label="이름" defaultValue="" />
        <CheckboxField {...args} />
      </SearchPanel>
      <section className="purchaseWorkspace" aria-label="PageShell 본문">
        <TextField label="지급일" type="date" defaultValue="2026-12-24" />
        <CheckboxField {...args} />
      </section>
    </div>
  ),
};
