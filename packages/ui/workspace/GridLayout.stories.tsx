import type { Meta, StoryObj } from "@storybook/react-vite";
import { GridLayout, GridPanel } from "./Workspace";

const titles = ["교육 과정", "과정 일정", "신청자", "준비 자료"];

/** 표 1~4개 배치. 900px 이하에서는 같은 순서로 한 열이 된다. */
const meta = {
  title: "업무 패턴/GridLayout",
  component: GridLayout,
  args: { children: null },
  argTypes: { children: { control: false } },
} satisfies Meta<typeof GridLayout>;
export default meta;
type Story = StoryObj<typeof meta>;

const panels = (count: number) => (
  <GridLayout>
    {titles.slice(0, count).map((title) => (
      <GridPanel key={title} title={title}>
        <p className="workEmpty">
          {title === "교육 과정"
            ? "조회 조건을 넣고 조회하세요."
            : "교육 과정에서 행을 선택하세요."}
        </p>
      </GridPanel>
    ))}
  </GridLayout>
);

export const 표1개: Story = { render: () => panels(1) };
export const 표2개: Story = { render: () => panels(2) };
export const 표3개: Story = { render: () => panels(3) };
export const 표4개: Story = { render: () => panels(4) };
