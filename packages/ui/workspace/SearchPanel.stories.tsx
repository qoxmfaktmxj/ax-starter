import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { GridPanel, SearchPanel, TextField } from "./Workspace";

const meta = {
  title: "컴포넌트/SearchPanel",
  component: SearchPanel,
  args: { "aria-label": "사원 검색" },
  render: (args) => (
    <GridPanel>
      <SearchPanel {...args}>
        <TextField label="사번" placeholder="사번 입력" />
        <TextField label="이름" placeholder="이름 입력" />
        <label>
          상태
          <select defaultValue="">
            <option value="">전체</option>
            <option value="ACTIVE">재직</option>
            <option value="LEAVE">휴직</option>
          </select>
        </label>
      </SearchPanel>
    </GridPanel>
  ),
} satisfies Meta<typeof SearchPanel>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 기본: Story = {};
export const 조회중: Story = { args: { pending: true } };
export const 비활성: Story = { args: { disabled: true } };

/** Enter와 조회 버튼이 같은 제출을 실행한다. 요청 중에는 다시 제출되지 않는다. */
export const 조회흐름: Story = {
  render: function SearchFlow(args) {
    const [pending, setPending] = useState(false);
    const [applied, setApplied] = useState("없음");
    const [name, setName] = useState("");
    return (
      <GridPanel>
        <SearchPanel
          {...args}
          pending={pending}
          onSubmit={(event) => {
            event.preventDefault();
            setPending(true);
            setTimeout(() => {
              setPending(false);
              setApplied(name || "전체");
            }, 900);
          }}
        >
          <TextField
            label="이름"
            placeholder="이름 입력"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </SearchPanel>
        <p className="workEmpty" role="status">
          적용한 조건: {applied}
        </p>
      </GridPanel>
    );
  },
};
