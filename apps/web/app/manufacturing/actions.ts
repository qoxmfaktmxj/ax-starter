// 제조 화면의 탭과 탭마다 열 수 있는 등록 명령.
import type { ManufacturingCommand } from "@/packages/contracts/manufacturing";

export const endpoint = "/api/manufacturing";
export const tabs = ["재고", "생산계획", "생산", "품질", "기준정보"] as const;
export type Tab = (typeof tabs)[number];
export type Action = ManufacturingCommand["action"];
export const labels = {
  item: "품목 등록",
  warehouse: "창고 등록",
  movement: "재고 입출고/이동",
  purchaseReceipt: "구매 입고 반영",
  bom: "BOM 등록",
  workOrder: "작업지시 등록",
  production: "생산실적 등록",
  qualityStandard: "품질 기준 등록",
  inspection: "품질 검사 등록",
  workCenter: "작업장 등록",
  routing: "공정 라우팅 등록",
  jobCard: "작업카드 처리",
} satisfies Record<Action, string>;
export type RegisterTab = Exclude<Tab, "생산계획">;
export const actionsByTab: Record<RegisterTab, Action[]> = {
  재고: ["movement", "purchaseReceipt"],
  생산: ["bom", "routing", "workOrder", "jobCard", "production"],
  품질: ["qualityStandard", "inspection"],
  기준정보: ["item", "warehouse", "workCenter"],
};
