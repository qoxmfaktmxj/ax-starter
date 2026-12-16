import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { ActionButton, SaveButton } from "./Workspace";

const meta = {
  title: "컴포넌트/SaveButton",
  component: SaveButton,
  args: { count: 3 },
} satisfies Meta<typeof SaveButton>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 기본: Story = {};
export const 저장중: Story = { args: { pending: true } };
export const 비활성: Story = { args: { count: 0, disabled: true } };

/** 누르면 저장 중으로 바뀌고 1.2초 뒤 변경 건수가 0이 된다. 업무 데이터는 보내지 않는다. */
export const 저장흐름: Story = {
  render: function SaveFlow() {
    const [count, setCount] = useState(3);
    const [pending, setPending] = useState(false);
    return (
      <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
        <SaveButton
          count={count}
          pending={pending}
          disabled={count === 0}
          onClick={() => {
            setPending(true);
            setTimeout(() => {
              setPending(false);
              setCount(0);
            }, 1200);
          }}
        />
        <ActionButton onClick={() => setCount(3)}>
          변경 3건 다시 만들기
        </ActionButton>
        <span role="status">{pending ? "저장 중" : `변경 ${count}건`}</span>
      </div>
    );
  },
};
