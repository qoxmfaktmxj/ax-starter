import type { Meta, StoryObj } from "@storybook/react-vite";
import { ActionButton } from "./Workspace";

const meta = {
  title: "컴포넌트/ActionButton",
  component: ActionButton,
  args: { children: "조회", primary: false, size: "regular" },
  argTypes: {
    size: { control: "inline-radio", options: ["compact", "regular", "large"] },
  },
} satisfies Meta<typeof ActionButton>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 기본: Story = {};
export const 주요행동: Story = { args: { primary: true, children: "저장" } };
export const 진행중: Story = {
  args: { primary: true, pending: true, pendingLabel: "저장 중" },
};
export const 비활성: Story = { args: { disabled: true } };
export const 선택됨: Story = {
  args: { "aria-pressed": true, children: "편집 모드" },
};

const sizes = ["compact", "regular", "large"] as const;
export const 상태모음: Story = {
  render: () => (
    <table>
      <thead>
        <tr>
          <th scope="col">크기</th>
          <th scope="col">기본</th>
          <th scope="col">주요 행동</th>
          <th scope="col">진행 중</th>
          <th scope="col">비활성</th>
        </tr>
      </thead>
      <tbody>
        {sizes.map((size) => (
          <tr key={size}>
            <th scope="row">{size}</th>
            <td>
              <ActionButton size={size}>조회</ActionButton>
            </td>
            <td>
              <ActionButton size={size} primary>
                저장
              </ActionButton>
            </td>
            <td>
              <ActionButton size={size} primary pending pendingLabel="저장 중">
                저장
              </ActionButton>
            </td>
            <td>
              <ActionButton size={size} disabled>
                조회
              </ActionButton>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  ),
};
