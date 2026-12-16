import type { Meta, StoryObj } from "@storybook/react-vite";
import { EmployeeStatusBadge } from "./EmployeeStatusBadge";

const meta = {
  title: "컴포넌트/EmployeeStatusBadge",
  component: EmployeeStatusBadge,
  args: { status: "ACTIVE" },
  argTypes: {
    status: {
      control: "inline-radio",
      options: ["ACTIVE", "LEAVE", "RETIRED"],
    },
  },
} satisfies Meta<typeof EmployeeStatusBadge>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 재직: Story = {};
export const 휴직: Story = { args: { status: "LEAVE" } };
/** 색이 정해지지 않은 상태는 글자만 표시한다. */
export const 퇴직: Story = { args: { status: "RETIRED" } };
