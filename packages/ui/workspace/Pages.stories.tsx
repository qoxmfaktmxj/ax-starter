import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { Pages } from "./Pages";

const meta = {
  title: "컴포넌트/Pages",
  component: Pages,
  args: { page: 2, hasNext: true, change: () => {} },
} satisfies Meta<typeof Pages>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 중간: Story = {};
export const 첫쪽: Story = { args: { page: 1 } };
export const 마지막쪽: Story = { args: { hasNext: false } };
export const 요청중: Story = { args: { busy: true } };

/** 첫 쪽이고 다음 쪽이 없으면 아무것도 그리지 않는다. */
export const 한쪽뿐: Story = { args: { page: 1, hasNext: false } };

/** 가상 목록 3쪽을 오간다. 서버 요청은 보내지 않는다. */
export const 이동: Story = {
  render: function PageFlow() {
    const [page, setPage] = useState(1);
    return (
      <Pages
        page={page}
        hasNext={page < 3}
        change={setPage}
        label="문서 페이지"
      />
    );
  },
};
