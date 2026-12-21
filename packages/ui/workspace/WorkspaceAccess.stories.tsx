import type { Meta, StoryObj } from "@storybook/react-vite";
import { WorkspaceAccess } from "./WorkspaceAccess";

const meta = {
  title: "화면 템플릿/WorkspaceAccess",
  component: WorkspaceAccess,
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof WorkspaceAccess>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 권한확인: Story = {};
export const 접근거부: Story = {
  args: { error: "업무 계정에 접근할 수 없습니다." },
};
