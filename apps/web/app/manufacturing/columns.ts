// 제조 화면 표의 열 정의와 표시 형식.
import { column } from "@/packages/grid/Table";

export const movementNames = {
  RECEIPT: "입고",
  ISSUE: "출고",
  TRANSFER: "이동",
  PURCHASE_RECEIPT: "구매 입고",
  SALES_ISSUE: "판매 출고",
  SALES_RETURN: "판매 반품",
  PURCHASE_RETURN: "구매 반품",
  SUBCONTRACT_SEND: "외주 자재 지급",
  SUBCONTRACT_RECEIPT: "외주 완성품 입고",
  PRODUCTION: "생산 실적",
  QUARANTINE: "부적합 격리",
  QUARANTINE_RELEASE: "격리 해제",
  REWORK: "재작업",
  SCRAP: "폐기",
};
export const statusNames = {
  DRAFT: "계획 중",
  CONVERTED: "전환 완료",
  CANCELLED: "취소",
};
export const demandNames = { SALES: "미납 수주", MANUAL: "수동 수요" };
export const amount = (value: string) =>
  value.replace(/(\.\d*?[1-9])0+$|\.0+$/, "$1");

// 품질
export const standardColumns = [
  column("code", "코드"),
  column("item", "품목"),
  column("checksLabel", "검사 항목"),
];
export const inspectionColumns = [
  column("order", "작업지시"),
  column("entry", "생산 실적"),
  column("standard", "품질 기준"),
  column("outcome", "판정"),
  column("timestamp", "검사 시각"),
];

// 기준정보
export const itemColumns = [
  column("code", "코드"),
  column("name", "명칭"),
  column("unit", "단위"),
];
export const warehouseColumns = [
  column("code", "코드"),
  column("name", "명칭"),
  column("purpose", "용도"),
];
export const workCenterColumns = [
  column("code", "코드"),
  column("name", "명칭"),
];

// 생산
export const orderColumns = [
  column("code", "코드"),
  column("bom", "BOM"),
  column("quantity", "지시 수량"),
  column("completed", "완료 수량"),
  column("status", "상태"),
];
export const bomColumns = [
  column("code", "코드"),
  column("product", "완제품"),
  column("detail", "자재 / 소요 수량"),
];
export const routingColumns = [
  column("code", "코드"),
  column("bom", "BOM"),
  column("operationsLabel", "공정 순서"),
];
export const jobCardColumns = [
  column("order", "작업지시"),
  column("ordinal", "순서"),
  column("name", "공정"),
  column("center", "작업장"),
  column("status", "상태"),
  column("start", "시작"),
  column("end", "완료"),
];

// 재고
export const balanceColumns = [
  column("item", "품목"),
  column("warehouse", "창고"),
  {
    ...column("quantity", "재고 수량"),
    kind: "decimal" as const,
    minWidth: 138,
  },
];
export const movementColumns = [
  { ...column("timestamp", "처리 시각"), minWidth: 160 },
  column("type", "구분"),
  { ...column("item", "품목"), minWidth: 198 },
  column("warehouse", "창고"),
  {
    ...column("quantity", "증감 수량"),
    kind: "decimal" as const,
    minWidth: 138,
  },
  column("entry", "재고 전표"),
  column("order", "작업지시"),
  column("sourceReference", "원천 문서"),
];

// 생산계획
const stockColumns = [
  column("onHand", "현재 재고"),
  column("incoming", "미완료 입고 예정"),
  column("committed", "기존 소요"),
];
export const planProductColumns = [
  column("item", "품목"),
  column("demand", "수요 수량"),
  ...stockColumns,
  column("toProduce", "생산 필요 수량"),
];
export const planSubassemblyColumns = [
  column("item", "품목"),
  column("bom", "BOM"),
  column("required", "소요 수량"),
  ...stockColumns,
  column("toProduce", "생산 필요 수량"),
];
export const planMaterialColumns = [
  column("item", "자재"),
  column("required", "소요 수량"),
  ...stockColumns,
  column("shortage", "부족 수량"),
];
