import type {
  DataScope,
  ExecutionContext,
  Permission,
} from "@/packages/core/authz";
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
    label: "인사 기준/발령",
    href: "/hr-register",
    icon: "people",
    detail: "직급, 직책, 발령 사유와 사원 발령 이력",
    group: "HR",
    permissions: ["hr.register.manage"],
  },
  {
    label: "복리후생",
    href: "/benefits",
    icon: "people",
    detail: "지원 기준, 신청과 처리 이력",
    group: "HR",
    permissions: ["benefits.self", "benefits.manage"],
  },
  {
    label: "근로시간제",
    href: "/work-regimes",
    icon: "people",
    detail: "선택근로, 탄력근로 배정과 기간 정산",
    group: "HR",
    permissions: ["attendance.self"],
  },
  {
    label: "급여",
    href: "/payroll",
    icon: "user",
    detail: "급여 항목, 월별 계산과 확정 명세",
    group: "HR",
    permissions: ["payroll.self", "payroll.manage"],
  },
  {
    label: "사원별 급여 기준",
    href: "/pay-profiles",
    icon: "people",
    detail: "효력일별 기본급과 예약 이력",
    group: "HR",
    permissions: ["payroll.manage"],
  },
  {
    label: "휴가",
    href: "/leave",
    icon: "list",
    detail: "휴가 부여, 신청과 승인",
    group: "HR",
    permissions: ["leave.self", "leave.manage"],
  },
  {
    label: "연차 발생",
    href: "/leave-accrual",
    icon: "list",
    detail: "법정 연차 발생, 사용 기한과 잔액",
    group: "HR",
    permissions: ["leave.self", "leave.manage"],
  },
  {
    label: "연차 사용촉진",
    href: "/leave-promotion",
    icon: "list",
    detail: "사용촉진 통보, 사용 계획과 지정",
    group: "HR",
    permissions: ["leave.self", "leave.manage"],
  },
  {
    label: "교육",
    href: "/training",
    icon: "people",
    detail: "교육 과정, 모집과 수강 이력",
    group: "HR",
    permissions: ["training.self", "training.manage"],
  },
  {
    label: "재무회계",
    href: "/finance",
    icon: "audit",
    detail: "계정과목, 전표와 시산표",
    group: "ERP",
    permissions: ["finance.manage"],
  },
  {
    label: "재고/생산",
    href: "/manufacturing",
    icon: "orders",
    detail: "창고 재고, 자재명세서와 작업지시",
    group: "ERP",
    permissions: ["manufacturing.manage"],
  },
  {
    label: "작업 현장",
    href: "/mes-terminal",
    icon: "orders",
    detail: "작업장 단말의 시작, 자재 투입과 실적 보고",
    group: "ERP",
    permissions: ["mes.execute"],
  },
  {
    label: "생산 현황",
    href: "/mes",
    icon: "orders",
    detail: "현장 배포, 공정 진행과 설비 효율",
    group: "ERP",
    permissions: ["manufacturing.manage"],
  },
  {
    label: "MES 기준정보",
    href: "/mes-master",
    icon: "list",
    detail: "공정, 작업표준, 설비, 사유와 근무조",
    group: "ERP",
    permissions: ["manufacturing.manage"],
  },
  {
    label: "로트 추적",
    href: "/lot-trace",
    icon: "orders",
    detail: "품목과 창고별 로트 수불 및 생산 이력",
    group: "ERP",
    permissions: ["manufacturing.manage"],
  },
  {
    label: "부적합 관리",
    href: "/nonconformance",
    icon: "orders",
    detail: "부적합 격리, 재작업, 재검사와 폐기",
    group: "ERP",
    permissions: ["manufacturing.manage"],
  },
  {
    label: "재고 평가",
    href: "/inventory-valuation",
    icon: "orders",
    detail: "창고별 재고 장부가액과 평가 근거",
    group: "ERP",
    permissions: ["finance.manage"],
  },
  {
    label: "영업/판매",
    href: "/sales",
    icon: "list",
    detail: "거래처, 견적, 수주부터 청구까지",
    group: "ERP",
    permissions: ["sales.manage"],
  },
  {
    label: "매출 세금계산서",
    href: "/sales-tax-invoices",
    icon: "list",
    detail: "청구별 세금계산서, 수정분과 대사",
    group: "ERP",
    permissions: ["sales.manage"],
  },
  {
    label: "고정자산",
    href: "/assets",
    icon: "orders",
    detail: "취득, 감가상각과 장부가액",
    group: "ERP",
    permissions: ["assets.manage"],
  },
  {
    label: "프로젝트",
    href: "/projects",
    icon: "list",
    detail: "작업, 투입시간과 실제원가",
    group: "ERP",
    permissions: ["projects.manage"],
  },
  {
    label: "인사평가",
    href: "/performance",
    icon: "people",
    detail: "평가 기준, 배정과 확정 결과",
    group: "HR",
    permissions: ["performance.self", "performance.manage"],
  },
  {
    label: "채용/입사",
    href: "/recruiting",
    icon: "people",
    detail: "채용 공고와 지원자 전형",
    group: "HR",
    permissions: ["recruiting.manage"],
  },
  {
    label: "설비보전/서비스",
    href: "/maintenance",
    icon: "list",
    detail: "예방보전 일정과 작업 이력",
    group: "ERP",
    permissions: ["maintenance.manage"],
  },
  {
    label: "퇴직 관리",
    href: "/retirement",
    icon: "people",
    detail: "퇴직 점검 기준과 확정",
    group: "HR",
    permissions: ["retirement.manage"],
  },
  {
    label: "퇴직금",
    href: "/severance",
    icon: "people",
    detail: "퇴직금 산정 근거와 확정 이력",
    group: "HR",
    permissions: ["retirement.manage", "payroll.manage"],
  },
  {
    label: "외주가공",
    href: "/subcontract",
    icon: "orders",
    detail: "지급 자재와 외주 완성품 입고",
    group: "ERP",
    permissions: ["subcontract.manage"],
  },
  {
    label: "조직 기준관리",
    href: "/org-master",
    icon: "people",
    detail: "부서 코드, 상위부서와 조직도",
    group: "HR",
    permissions: ["org.master.manage"],
  },
  {
    label: "인사기록카드",
    href: "/personnel",
    icon: "user",
    detail: "경력, 학력, 자격과 인사 기록",
    group: "HR",
    permissions: ["personnel.manage", "personnel.self"],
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
    label: "공급사 견적 비교",
    group: "ERP",
    href: "/purchase-rfqs",
    icon: "orders",
    detail: "공급사별 견적 비교, 선정 사유와 발주 전환",
    permissions: ["purchase.order.create"],
  },
  {
    label: "구매 반품",
    group: "ERP",
    href: "/purchase-returns",
    icon: "orders",
    detail: "입고 행과 로트별 반품, 매입 채무 감소",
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

type ShortcutAccess = {
  dataScope: DataScope;
  fields?: Pick<ExecutionContext["fieldGrants"], "salary">;
  salaryRead?: boolean;
};
export function canSeeSeverance(
  permissions: readonly Permission[],
  access?: ShortcutAccess,
) {
  return (
    access?.dataScope === "ALL" &&
    permissions.includes("retirement.manage") &&
    canSeePayProfiles(permissions, access)
  );
}
function canSeePayProfiles(
  permissions: readonly Permission[],
  access?: ShortcutAccess,
) {
  return Boolean(
    access &&
    (access.dataScope === "ORG" || access.dataScope === "ALL") &&
    (access.salaryRead ?? access.fields?.salary?.read) &&
    permissions.includes("payroll.manage"),
  );
}
export function availableShortcuts(
  permissions: readonly Permission[],
  access?: ShortcutAccess,
) {
  return shortcuts.filter((item) => {
    if (item.href === "/severance") return canSeeSeverance(permissions, access);
    if (item.href === "/pay-profiles")
      return canSeePayProfiles(permissions, access);
    return item.permissions.some((permission) =>
      permissions.includes(permission),
    );
  });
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
