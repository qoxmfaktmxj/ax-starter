import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { ConfirmDialogExample } from "./ConfirmDialogExample";
import { ConfirmDialog } from "./ConfirmDialog";
import { ActionButton, TextField } from "./workspace/Workspace";

const meta = {
  title: "컴포넌트/ConfirmDialog",
  component: ConfirmDialog,
  args: {
    open: false,
    title: "선택한 사원 2명을 삭제 예정으로 표시할까요?",
    description: "저장 전에는 복구할 수 있습니다.",
    confirmLabel: "삭제 예정으로 표시",
    onConfirm: () => {},
    onCancel: () => {},
  },
  // 닫으면 연 버튼으로 포커스가 돌아오는지, Esc가 취소인지 함께 확인한다.
  render: function ConfirmFlow(args) {
    const [open, setOpen] = useState(args.open);
    const [last, setLast] = useState("없음");
    const close = (result: string) => () => {
      setOpen(false);
      setLast(result);
    };
    return (
      <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
        <ActionButton onClick={() => setOpen(true)}>삭제</ActionButton>
        <span role="status">마지막 선택: {last}</span>
        <ConfirmDialog
          {...args}
          open={open}
          onConfirm={close("확인")}
          onCancel={close("취소")}
        />
      </div>
    );
  },
} satisfies Meta<typeof ConfirmDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 확인: Story = {};
export const 열린상태: Story = { args: { open: true } };
export const 처리중: Story = { args: { open: true, pending: true } };

// window.prompt 대신 쓴다. 빈 값으로 확인하면 브라우저 검증이 먼저 막는다.
export const 입력받기: Story = {
  args: {
    open: true,
    title: "새 사원 추가",
    description: "사번은 영문 대문자, 숫자, 하이픈을 쓸 수 있습니다.",
    confirmLabel: "추가",
  },
  render: function PromptFlow(args) {
    const [open, setOpen] = useState(args.open);
    const [added, setAdded] = useState("없음");
    const [employeeNo, setEmployeeNo] = useState("");
    const [name, setName] = useState("");
    return (
      <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
        <ActionButton onClick={() => setOpen(true)}>사원 추가</ActionButton>
        <span role="status">추가한 사원: {added}</span>
        <ConfirmDialog
          {...args}
          open={open}
          onCancel={() => setOpen(false)}
          onConfirm={() => {
            setAdded(`${employeeNo} ${name}`);
            setOpen(false);
          }}
        >
          <TextField
            label="사번"
            required
            pattern="[A-Z0-9-]+"
            value={employeeNo}
            onChange={(event) => setEmployeeNo(event.target.value)}
          />
          <TextField
            label="이름"
            required
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </ConfirmDialog>
      </div>
    );
  },
};

export const 중첩확인: Story = { render: () => <ConfirmDialogExample /> };
