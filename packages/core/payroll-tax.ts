import type {
  PayrollItemKind,
  PayrollNonTaxableKind,
} from "../contracts/payroll";

// 소득세법 제12조제3호러목: 식사를 제공받지 않는 근로자의 월 20만원 이하 식사대.
export const mealAllowanceMonthlyLimit = 200000n;
export const localIncomeTaxRule = "근로소득분 소득세의 10%, 10원 미만 절사";
export const localIncomeTaxSource =
  "https://www.law.go.kr/LSW/lsLinkProc.do?lsNm=%EC%A7%80%EB%B0%A9%EC%84%B8%EB%B2%95&joNo=010313&mode=11";
export const payrollDefaultAccounts = {
  earning: "5100",
  deduction: "2300",
  localIncomeTax: "2310",
  payable: "2200",
} as const;

const wholeWon = /^(?:0|[1-9]\d{0,14})$/;
const signedWon = /^-?(?:0|[1-9]\d{0,14})$/;

// 지방세법 제103조의13: 원천징수하는 소득세의 100분의 10을 특별징수한다.
// 지방회계법 제55조에 따라 10원 미만은 버린다. 소득세가 소액 부징수로 0원이면 0원이다.
export function localIncomeTax(incomeTax: string) {
  if (!wholeWon.test(incomeTax))
    throw new RangeError("소득세는 0원 이상의 원 단위 금액이어야 합니다.");
  return ((BigInt(incomeTax) / 100n) * 10n).toString();
}

export function nonTaxableAmount(
  lines: {
    kind: PayrollItemKind;
    amount: string;
    nonTaxable?: PayrollNonTaxableKind | null;
  }[],
  mealExempt: boolean,
) {
  if (!mealExempt) return "0";
  const meal = lines
    .filter((line) => line.kind === "earning" && line.nonTaxable === "MEAL")
    .reduce((sum, line) => sum + BigInt(line.amount), 0n);
  const exempt =
    meal < mealAllowanceMonthlyLimit ? meal : mealAllowanceMonthlyLimit;
  return (exempt > 0n ? exempt : 0n).toString();
}

export type PayrollJournalRole = "earning" | "payable" | "deduction";
export type PayrollJournalLine = {
  code: string;
  debit: string;
  credit: string;
  role: PayrollJournalRole;
};

// 계정별로 합산한 급여 전표. 계정이 없는 이전 확정본은 기본 계정을 쓴다.
export function payrollJournalLines(
  lines: { kind: PayrollItemKind; amount: string; accountCode?: string }[],
  net: string,
): PayrollJournalLine[] {
  const balances = new Map<
    string,
    { role: PayrollJournalRole; balance: bigint }
  >();
  const add = (code: string, role: PayrollJournalRole, amount: bigint) => {
    const entry = balances.get(code) ?? { role, balance: 0n };
    if (entry.role !== role)
      throw new RangeError("한 계정을 지급과 공제에 함께 쓸 수 없습니다.");
    entry.balance += amount;
    balances.set(code, entry);
  };
  for (const line of lines) {
    if (!signedWon.test(line.amount))
      throw new RangeError("급여 금액은 원 단위여야 합니다.");
    const earning = line.kind === "earning";
    add(
      line.accountCode ??
        (earning
          ? payrollDefaultAccounts.earning
          : payrollDefaultAccounts.deduction),
      earning ? "earning" : "deduction",
      earning ? BigInt(line.amount) : -BigInt(line.amount),
    );
  }
  if (!signedWon.test(net))
    throw new RangeError("실지급액은 원 단위여야 합니다.");
  add(payrollDefaultAccounts.payable, "payable", -BigInt(net));
  let total = 0n;
  for (const { balance } of balances.values()) total += balance;
  if (total !== 0n)
    throw new RangeError(
      "지급 합계는 공제 합계와 실지급액의 합과 같아야 합니다.",
    );
  const order: PayrollJournalRole[] = ["earning", "payable", "deduction"];
  return [...balances.entries()]
    .filter(([, { balance }]) => balance !== 0n)
    .sort(
      ([a, left], [b, right]) =>
        order.indexOf(left.role) - order.indexOf(right.role) ||
        a.localeCompare(b),
    )
    .map(([code, { role, balance }]) => ({
      code,
      debit: balance > 0n ? balance.toString() : "0",
      credit: balance < 0n ? (-balance).toString() : "0",
      role,
    }));
}
