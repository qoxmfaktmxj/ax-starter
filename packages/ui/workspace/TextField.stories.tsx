import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { TextField } from "./Workspace";

const meta = {
  title: "컴포넌트/TextField",
  component: TextField,
  args: { label: "사번", placeholder: "사번 입력" },
  decorators: [
    (Story) => (
      <div style={{ display: "grid", gap: 4, maxWidth: 320 }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof TextField>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 기본: Story = {};
export const 포커스: Story = {
  args: { autoFocus: true, defaultValue: "E012" },
};
export const 안내문구: Story = { args: { hint: "영문과 숫자 20자 이내" } };
export const 읽기전용: Story = {
  args: { readOnly: true, defaultValue: "E2026001" },
};
export const 비활성: Story = {
  args: { disabled: true, defaultValue: "E2026001" },
};
export const 오류: Story = {
  args: {
    defaultValue: "E2026001-EXTRA-LONG-VALUE",
    error: "사번은 20자 이내로 입력하세요.",
  },
};

/** 20자를 넘으면 오류가 나타나고 고치면 사라진다. 입력값은 유지한다. */
export const 길이검증: Story = {
  render: function LengthCheck(args) {
    const [value, setValue] = useState("E2026001-EXTRA-LONG-VALUE");
    return (
      <TextField
        {...args}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        error={value.length > 20 ? "사번은 20자 이내로 입력하세요." : undefined}
      />
    );
  },
};
