import type { Meta, StoryObj } from "@storybook/react-vite";
import { useRef, useState } from "react";
import { DirtyDialog } from "./DirtyDialog";
import "./workspace/workspace.css";

const meta = {
  title: "컴포넌트/DirtyDialog",
  component: DirtyDialog,
  args: {
    open: false,
    count: 2,
    canSave: true,
    onContinue: () => {},
    onDiscard: () => {},
  },
  // 닫으면 호출한 버튼으로 포커스가 돌아오는지 함께 확인한다.
  render: function DirtyFlow(args) {
    const [open, setOpen] = useState(args.open);
    const [last, setLast] = useState("없음");
    const trigger = useRef<HTMLButtonElement>(null);
    const close = (result: string) => () => {
      setOpen(false);
      setLast(result);
    };
    return (
      <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
        <button
          ref={trigger}
          type="button"
          data-action="secondary"
          onClick={() => setOpen(true)}
        >
          다른 메뉴로 이동
        </button>
        <span role="status">마지막 선택: {last}</span>
        <DirtyDialog
          {...args}
          open={open}
          returnFocusRef={trigger}
          onContinue={close("계속 편집")}
          onDiscard={close("버리고 이동")}
          onSave={args.onSave && close("저장 후 이동")}
        />
      </div>
    );
  },
} satisfies Meta<typeof DirtyDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 버리기만: Story = {};
export const 저장후이동: Story = { args: { onSave: () => {} } };
export const 저장불가: Story = {
  args: { onSave: () => {}, canSave: false },
};
export const 열린상태: Story = { args: { open: true, onSave: () => {} } };
