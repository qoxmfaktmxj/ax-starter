import type { Permission } from "@/packages/core/authz";
import type { WorkspaceIconName } from "@/packages/ui/workspace/WorkspaceIcon";

const shortcuts: {
  label: string;
  href: string;
  icon: WorkspaceIconName;
  detail: string;
  permission: Permission;
  area: "hr" | "erp" | "shared";
}[] = [
  {
    label: "사원관리",
    area: "hr",
    href: "/employees",
    icon: "people",
    detail: "사원 명부와 상세 정보 조회",
    permission: "emp.read",
  },
  {
    label: "인사/조직",
    area: "hr",
    href: "/organization",
    icon: "user",
    detail: "소속 조직과 책임자 확인",
    permission: "emp.read",
  },
  {
    label: "내 신청함",
    area: "hr",
    href: "/my-requests",
    icon: "inbox",
    detail: "교육 신청 작성과 초안 조회",
    permission: "education.draft",
  },
  {
    label: "내 결재함",
    area: "shared",
    href: "/approvals",
    icon: "inbox",
    detail: "내 차례인 신청 검토와 처리 이력",
    permission: "approval.decide",
  },
  {
    label: "구매요청",
    area: "erp",
    href: "/purchasing",
    icon: "inbox",
    detail: "요청 품목과 수량 작성",
    permission: "purchase.request",
  },
  {
    label: "발주 대기",
    area: "erp",
    href: "/purchase-orders",
    icon: "inbox",
    detail: "승인 수량을 공급사별 발주 초안에 배정",
    permission: "purchase.order.create",
  },
  {
    label: "입고 장부",
    area: "erp",
    href: "/purchase-receipts",
    icon: "orders",
    detail: "발주별 입고 위치와 수량 조회",
    permission: "purchase.order.create",
  },
  {
    label: "결재선 관리",
    area: "shared",
    href: "/approval-policies",
    icon: "people",
    detail: "업무별 단계와 결재자 설정",
    permission: "approval.policy.manage",
  },
  {
    label: "감사 기록",
    area: "shared",
    href: "/audit",
    icon: "audit",
    detail: "업무 처리 이력 조회",
    permission: "audit.read",
  },
];

export function availableShortcuts(permissions: readonly Permission[]) {
  return shortcuts.filter((item) => permissions.includes(item.permission));
}

export function groupwareMenu(
  available: ReturnType<typeof availableShortcuts>,
  currentPath?: string,
) {
  return [
    ...available.map(({ label, icon, href }) => ({
      label,
      icon,
      active: href === currentPath,
      onSelect: () => window.location.assign(href),
    })),
    {
      label: "디자인 시스템",
      icon: "layout" as const,
      onSelect: () => window.location.assign("/design-system"),
    },
  ];
}
