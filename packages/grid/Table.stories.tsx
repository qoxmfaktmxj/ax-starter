import type { Meta, StoryObj } from "@storybook/react-vite";
import { column, Table } from "./Table";
import "../ui/workspace/forms.css";

const columns = [
  column("orderNo", "작업지시"),
  column("item", "품목"),
  column("status", "상태"),
];
const rows = Array.from({ length: 23 }, (_, index) => ({
  id: String(index + 1),
  orderNo: `WO-2612-${String(index + 1).padStart(3, "0")}`,
  item: ["브래킷 A", "하우징 B", "커버 C"][index % 3],
  status: ["대기", "진행", "완료"][index % 3],
}));

const meta = {
  title: "컴포넌트/Table",
  component: Table,
  args: { title: "작업지시", columns, rows },
} satisfies Meta<typeof Table>;
export default meta;
type Story = StoryObj<typeof meta>;

// 10행씩 나눠 보여준다. 23행이면 3쪽이다.
export const 여러쪽: Story = {};
export const 한쪽: Story = { args: { rows: rows.slice(0, 4) } };
export const 조회결과없음: Story = { args: { rows: [] } };
