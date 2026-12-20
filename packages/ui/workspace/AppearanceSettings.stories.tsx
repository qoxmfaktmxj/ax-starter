import type { Meta, StoryObj } from "@storybook/react-vite";
import { AppearanceSettings } from "./AppearanceSettings";

/**
 * 버튼을 누르면 화면 설정 대화상자가 열린다. 여기서 바꾼 브랜드, 명암, 표 밀도는
 * html 속성에 바로 적용된다. 위 도구 모음을 바꾸면 도구 모음 값으로 돌아간다.
 */
const meta = {
  title: "컴포넌트/AppearanceSettings",
  component: AppearanceSettings,
  args: { layout: "side" },
  argTypes: { layout: { control: "inline-radio", options: ["side", "top"] } },
  decorators: [
    (Story) => (
      <nav className="workspaceNavigation" style={{ maxWidth: 240 }}>
        <div className="workspaceMenuTools">
          <Story />
        </div>
      </nav>
    ),
  ],
} satisfies Meta<typeof AppearanceSettings>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 메뉴배치고정: Story = {};
export const 메뉴배치선택: Story = { args: { onLayoutChange: () => {} } };
