import type { Permission } from "@/packages/core/authz";
import type { WorkspaceIconName } from "@/packages/ui/workspace/WorkspaceIcon";

const shortcuts: {
  label: string;
  href: string;
  icon: WorkspaceIconName;
  detail: string;
  permissions: Permission[];
  group: "HR" | "ERP" | "결재" | "소통" | "관리";
}[] = [
  {
    label: "내 인사정보",
    href: "/my-profile",
    icon: "user",
    detail: "내 출퇴근 기록과 근무시간 확인",
    permissions: ["emp.read", "attendance.self"],
    group: "HR",
  },
  {
    label: "사원관리",
    group: "HR",
    href: "/employees",
    icon: "people",
    detail: "사원 명부와 상세 정보 조회",
    permissions: ["emp.read"],
  },
  {
    label: "인사/조직",
    group: "HR",
    href: "/organization",
    icon: "user",
    detail: "소속 조직과 책임자 확인",
    permissions: ["emp.read"],
  },
  {
    label: "내 신청함",
    group: "HR",
    href: "/my-requests",
    icon: "inbox",
    detail: "교육 신청 작성과 초안 조회",
    permissions: ["education.draft"],
  },
  {
    label: "구매요청",
    group: "ERP",
    href: "/purchasing",
    icon: "inbox",
    detail: "요청 품목과 수량 작성",
    permissions: ["purchase.request"],
  },
  {
    label: "발주 대기",
    group: "ERP",
    href: "/purchase-orders",
    icon: "inbox",
    detail: "승인 수량을 공급사별 발주 초안에 배정",
    permissions: ["purchase.order.create"],
  },
  {
    label: "입고 장부",
    group: "ERP",
    href: "/purchase-receipts",
    icon: "orders",
    detail: "발주별 입고 위치와 수량 조회",
    permissions: ["purchase.order.create"],
  },
  {
    label: "상신한 건",
    href: "/approvals?box=mine",
    icon: "inbox",
    detail: "제출한 신청의 결재 진행 상태",
    permissions: ["education.draft", "purchase.request"],
    group: "결재",
  },
  {
    label: "내 결재함",
    group: "결재",
    href: "/approvals?box=pending",
    icon: "inbox",
    detail: "내 차례인 신청 검토와 처리 이력",
    permissions: ["approval.decide"],
  },
  {
    label: "채팅",
    href: "/chat",
    icon: "people",
    detail: "직원 대화방과 멘션",
    permissions: ["chat.use"],
    group: "소통",
  },
  {
    label: "메일",
    href: "/mail",
    icon: "mail",
    detail: "받은편지함과 메일 쓰기",
    permissions: ["mail.use"],
    group: "소통",
  },
  {
    label: "결재선 관리",
    group: "관리",
    href: "/approval-policies",
    icon: "people",
    detail: "업무별 단계와 결재자 설정",
    permissions: ["approval.policy.manage"],
  },
  {
    label: "감사 기록",
    group: "관리",
    href: "/audit",
    icon: "audit",
    detail: "업무 처리 이력 조회",
    permissions: ["audit.read"],
  },
];

export function availableShortcuts(permissions: readonly Permission[]) {
  return shortcuts.filter((item) =>
    item.permissions.some((permission) => permissions.includes(permission)),
  );
}

export function groupwareMenu(
  available: ReturnType<typeof availableShortcuts>,
  currentPath?: string,
) {
  const url = new URL(currentPath ?? "/", "http://localhost");
  const current =
    url.pathname === "/approvals"
      ? "/approvals?box=" +
        (url.searchParams.get("box") === "mine" ? "mine" : "pending")
      : url.pathname;
  return [
    ...available.map(({ label, icon, group, href }) => ({
      label,
      icon,
      group,
      href,
      active: href === current,
    })),
    {
      label: "디자인 시스템",
      icon: "layout" as const,
      href: "/design-system",
      active: current === "/design-system",
    },
  ];
}
