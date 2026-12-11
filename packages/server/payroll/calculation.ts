import type {
  PayrollBenefit,
  PayrollItem,
  PayrollLine,
  PayrollSnapshot,
} from "../../contracts/payroll";
import { financeMoney } from "../../contracts/finance";
import { ApiError } from "../auth/context";

export const wholeWonSalary = (salary: string | null) =>
  salary?.match(/^([1-9]\d{0,13})(?:\.0{1,2})?$/)?.[1];

export function calculateAmounts(
  salary: string | null,
  inputs: Pick<PayrollLine, "code" | "amount" | "reason">[],
  items: Pick<PayrollItem, "code" | "name" | "kind">[],
  benefits: PayrollBenefit[] = [],
  baseReason = "사원관리 월 기본급",
): Pick<PayrollSnapshot, "amounts" | "gross" | "deductions" | "net"> {
  const base = wholeWonSalary(salary);
  if (!base)
    throw new ApiError(
      422,
      "PAYROLL_SALARY",
      "사원관리에서 월 기본급을 원 단위로 등록하세요.",
    );
  const amounts: PayrollLine[] = [
    {
      code: "BASE",
      name: "기본급",
      kind: "earning",
      amount: base,
      reason: baseReason,
    },
  ];
  const catalog = new Map(items.map((item) => [item.code, item]));
  const applied = new Set<string>();
  for (const input of inputs) {
    const item = catalog.get(input.code);
    if (!item || applied.has(input.code))
      throw new ApiError(
        422,
        "PAYROLL_ITEM",
        "사용 중인 지급/공제 항목을 중복 없이 선택하세요.",
      );
    applied.add(input.code);
    amounts.push({ ...input, name: item.name, kind: item.kind });
  }
  for (const benefit of benefits) {
    amounts.push({
      code: "BENEFIT_" + benefit.id,
      name: benefit.name,
      kind: benefit.kind,
      amount: benefit.amount,
      reason: "복리후생 승인 금액",
    });
  }
  let gross = 0n;
  let deductions = 0n;
  for (const line of amounts) {
    if (line.kind === "earning") gross += BigInt(line.amount);
    else deductions += BigInt(line.amount);
  }
  if (deductions > gross)
    throw new ApiError(
      422,
      "PAYROLL_DEDUCTION",
      "공제 합계는 지급 합계 이하여야 합니다.",
    );
  const net = gross - deductions;
  const absDeduction = deductions < 0n ? -deductions : deductions;
  if (
    ![gross, absDeduction, net].every(
      (amount) => financeMoney.safeParse(amount.toString()).success,
    )
  )
    throw new ApiError(
      422,
      "PAYROLL_AMOUNT_LIMIT",
      "급여 전표의 원 단위 금액 범위를 초과했습니다.",
    );
  return {
    amounts,
    gross: gross.toString(),
    deductions: deductions.toString(),
    net: net.toString(),
  };
}
