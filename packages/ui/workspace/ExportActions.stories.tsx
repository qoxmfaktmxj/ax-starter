import type { Meta, StoryObj } from "@storybook/react-vite";
import { ExportActions, ExportResult } from "./ExportActions";

const meta = {
  title: "컴포넌트/ExportActions",
  component: ExportActions,
  args: { onRequest: () => {} },
  argTypes: {
    pending: { control: "inline-radio", options: [null, "xlsx", "pdf"] },
  },
} satisfies Meta<typeof ExportActions>;
export default meta;
type Story = StoryObj<typeof meta>;

export const 목록내보내기: Story = {};
export const 선택행내보내기: Story = { args: { selected: true } };
export const 요청중: Story = { args: { pending: "xlsx" } };
export const 비활성: Story = { args: { disabled: true } };

const results = ["PENDING", "RUNNING", "SUCCEEDED", "DENIED", "FAILED"];
/** 완료한 작업만 다운로드 링크를 보여 준다. 주소는 예시이며 서버가 다시 인가한다. */
export const 결과상태: Story = {
  render: () => (
    <div style={{ display: "grid", gap: 16 }}>
      {results.map((status) => (
        <ExportResult
          key={status}
          format="xlsx"
          status={status}
          snapshotAt={
            status === "SUCCEEDED" ? "2026-12-16T01:30:00.000Z" : null
          }
          downloadHref="#"
        />
      ))}
    </div>
  ),
};
