import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { SelectField } from "./SelectField";
import { SearchPanel } from "./Workspace";
import "./page.css";

const options = [
  { id: "hq", label: "본사" },
  { id: "plant", label: "1공장" },
  { id: "lab", label: "연구소" },
];

// 배치와 테두리는 담는 곳이 정한다. 조회 조건(SearchPanel)은 가로, PageShell 본문은 세로다.
const meta = {
  title: "컴포넌트/SelectField",
  component: SelectField,
  args: { label: "조직", options },
} satisfies Meta<typeof SelectField>;
export default meta;
type Story = StoryObj<typeof meta>;

const inPage: Story["decorators"] = [
  (Story) => (
    <section className="purchaseWorkspace" style={{ maxWidth: 280 }}>
      <Story />
    </section>
  ),
];

export const 필수선택: Story = { decorators: inPage };
export const 전체허용: Story = {
  decorators: inPage,
  args: { optional: "전체" },
};
export const 비활성: Story = {
  decorators: inPage,
  args: { value: "plant", disabled: true },
};
export const 값바꾸기: Story = {
  decorators: inPage,
  render: function Controlled(args) {
    const [value, setValue] = useState("hq");
    return (
      <>
        <SelectField {...args} value={value} onChange={setValue} />
        <p role="status">선택한 값: {value}</p>
      </>
    );
  },
};
export const 조회조건: Story = {
  decorators: [
    (Story) => (
      <SearchPanel aria-label="조회 조건" onSubmit={(e) => e.preventDefault()}>
        <Story />
      </SearchPanel>
    ),
  ],
  args: { optional: "전체" },
};
