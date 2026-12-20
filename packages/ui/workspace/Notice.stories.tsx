import type { Meta, StoryObj } from "@storybook/react-vite";
import { Notice } from "./Notice";

const meta = {
  title: "컴포넌트/Notice",
  component: Notice,
  args: { children: "불러오는 중입니다." },
} satisfies Meta<typeof Notice>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 안내: Story = {};
export const 성공: Story = {
  args: { tone: "success", children: "3건을 저장했습니다." },
};
// 실패에는 이유와 다음 행동을 적는다.
export const 오류: Story = {
  args: {
    tone: "error",
    children:
      "다른 사용자가 먼저 저장했습니다. 최신 값을 확인한 뒤 다시 저장하세요.",
  },
};
