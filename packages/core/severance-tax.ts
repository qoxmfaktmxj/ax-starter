import { workDate } from "../contracts/day-work";
import type { SeveranceIssue } from "../contracts/severance";
import type {
  SeveranceTaxInput,
  SeveranceTaxResult,
} from "../contracts/severance-tax";
import { shiftDay } from "./day-work";

export const severanceTaxRuleVersion = "KR-RETIREMENT-INCOME-TAX-2023-v1";
/** 2023-01-01 이후 퇴직분에 개정 근속연수공제를 적용한다. */
export const severanceTaxEffectiveFrom = "2023-01-01";

const won = /^(0|[1-9]\d{0,15})$/;
const issue = (code: string, message: string): SeveranceIssue => ({
  code,
  message,
});

// 소득세법 제48조 제1항 제1호 근속연수공제(2023-01-01 이후 퇴직).
const serviceYearTable = [
  { upTo: 5, base: 0n, from: 0, rate: 1_000_000n },
  { upTo: 10, base: 5_000_000n, from: 5, rate: 2_000_000n },
  { upTo: 20, base: 15_000_000n, from: 10, rate: 2_500_000n },
  { upTo: Infinity, base: 40_000_000n, from: 20, rate: 3_000_000n },
];
// 소득세법 제48조 제1항 제2호 환산급여공제. 비율은 백분율 정수다.
const convertedTable = [
  { upTo: 8_000_000n, base: 0n, from: 0n, percent: 100n },
  { upTo: 70_000_000n, base: 8_000_000n, from: 8_000_000n, percent: 60n },
  { upTo: 100_000_000n, base: 45_200_000n, from: 70_000_000n, percent: 55n },
  {
    upTo: 300_000_000n,
    base: 61_700_000n,
    from: 100_000_000n,
    percent: 45n,
  },
  { upTo: null, base: 151_700_000n, from: 300_000_000n, percent: 35n },
];
// 소득세법 제55조 제1항 기본세율(2023-01-01 이후).
const rateTable = [
  { upTo: 14_000_000n, base: 0n, from: 0n, percent: 6n },
  { upTo: 50_000_000n, base: 840_000n, from: 14_000_000n, percent: 15n },
  { upTo: 88_000_000n, base: 6_240_000n, from: 50_000_000n, percent: 24n },
  {
    upTo: 150_000_000n,
    base: 15_360_000n,
    from: 88_000_000n,
    percent: 35n,
  },
  {
    upTo: 300_000_000n,
    base: 37_060_000n,
    from: 150_000_000n,
    percent: 38n,
  },
  {
    upTo: 500_000_000n,
    base: 94_060_000n,
    from: 300_000_000n,
    percent: 40n,
  },
  {
    upTo: 1_000_000_000n,
    base: 174_060_000n,
    from: 500_000_000n,
    percent: 42n,
  },
  { upTo: null, base: 384_060_000n, from: 1_000_000_000n, percent: 45n },
];

function bracket(
  table: {
    upTo: bigint | null;
    base: bigint;
    from: bigint;
    percent: bigint;
  }[],
  amount: bigint,
) {
  const row = table.find(({ upTo }) => upTo === null || amount <= upTo)!;
  // 원 미만은 버린다.
  return row.base + ((amount - row.from) * row.percent) / 100n;
}

export function serviceYearDeduction(years: number) {
  const row = serviceYearTable.find(({ upTo }) => years <= upTo)!;
  return row.base + BigInt(years - row.from) * row.rate;
}

export function convertedSalaryDeduction(converted: bigint) {
  return bracket(convertedTable, converted);
}

export function basicIncomeTax(taxBase: bigint) {
  return bracket(rateTable, taxBase);
}

function addMonths(date: string, months: number) {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7)) - 1 + months;
  const target = new Date(Date.UTC(year, month, 1));
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(Number(date.slice(8, 10)), last));
  return target.toISOString().slice(0, 10);
}

/** 시작일부터 종료일까지(양끝 포함) 월수. 1개월 미만 끝수는 1개월로 본다. */
export function inclusiveMonths(from: string, to: string) {
  const end = shiftDay(to, 1);
  let months = 0;
  while (addMonths(from, months + 1) <= end) months += 1;
  return addMonths(from, months) < end ? months + 1 : months;
}

/** 근로하지 않은 기간의 월수. 1개월 미만 끝수는 버린다. */
export function excludedServiceMonths(from: string, to: string) {
  const end = shiftDay(to, 1);
  let months = 0;
  while (addMonths(from, months + 1) <= end) months += 1;
  return months;
}

const tenWon = (amount: bigint) => (amount / 10n) * 10n;

export function calculateSeveranceTax(
  input: SeveranceTaxInput,
): SeveranceTaxResult {
  const issues: SeveranceIssue[] = [];
  const base: SeveranceTaxResult = {
    status: "REVIEW_REQUIRED",
    issues,
    ruleVersion: severanceTaxRuleVersion,
    retirementIncome: input.retirementIncome,
    serviceMonths: null,
    excludedMonths: null,
    serviceYears: null,
    serviceYearDeduction: null,
    convertedSalary: null,
    convertedSalaryDeduction: null,
    taxBase: null,
    convertedTax: null,
    incomeTax: null,
    localIncomeTax: null,
    irpTransfer: input.irpTransfer,
    deferredIncomeTax: null,
    deferredLocalIncomeTax: null,
    withheldIncomeTax: null,
    withheldLocalIncomeTax: null,
    cashPayout: null,
  };
  const dates = [input.hireDate, input.lastEmploymentDate];
  if (
    !dates.every((date) => workDate.safeParse(date).success) ||
    input.hireDate > input.lastEmploymentDate
  )
    issues.push(issue("SERVICE_DATES", "입사일과 마지막 재직일을 확인하세요."));
  else if (input.lastEmploymentDate < severanceTaxEffectiveFrom)
    issues.push(
      issue(
        "RULE_PERIOD",
        "2023년 1월 1일 전 퇴직분은 퇴직소득세 자동 산정 범위가 아닙니다.",
      ),
    );
  if (!won.test(input.retirementIncome) || !won.test(input.irpTransfer))
    issues.push(issue("AMOUNT", "퇴직소득금액과 IRP 이전액을 확인하세요."));
  else if (BigInt(input.irpTransfer) > BigInt(input.retirementIncome))
    issues.push(
      issue("IRP_EXCEEDS", "IRP 이전액은 퇴직소득금액을 초과할 수 없습니다."),
    );
  const exclusions = [...input.serviceExclusions].sort((a, b) =>
    a.from.localeCompare(b.from),
  );
  if (
    exclusions.some(
      (row, index) =>
        !workDate.safeParse(row.from).success ||
        !workDate.safeParse(row.to).success ||
        row.from > row.to ||
        row.from < input.hireDate ||
        row.to > input.lastEmploymentDate ||
        (index > 0 && row.from <= exclusions[index - 1].to),
    )
  )
    issues.push(
      issue(
        "SERVICE_EXCLUSION",
        "근속 제외기간이 재직 범위 안에서 겹치지 않는지 확인하세요.",
      ),
    );
  if (issues.length) return base;

  const serviceMonths = inclusiveMonths(
    input.hireDate,
    input.lastEmploymentDate,
  );
  const excludedMonths = exclusions.reduce(
    (sum, row) => sum + excludedServiceMonths(row.from, row.to),
    0,
  );
  const serviceYears = Math.max(
    1,
    Math.ceil((serviceMonths - excludedMonths) / 12),
  );
  const income = BigInt(input.retirementIncome);
  const yearDeduction = serviceYearDeduction(serviceYears);
  const deduction = yearDeduction < income ? yearDeduction : income;
  const years = BigInt(serviceYears);
  // 법령은 과세표준의 원 미만만 정한다(국고금 관리법 제47조 제2항).
  // 중간값도 원천징수영수증처럼 원 단위로 기재하도록 단계마다 원 미만을 버린다.
  const converted = ((income - deduction) * 12n) / years;
  const convertedDeduction = convertedSalaryDeduction(converted);
  const taxBase =
    converted > convertedDeduction ? converted - convertedDeduction : 0n;
  const convertedTax = basicIncomeTax(taxBase);
  const incomeTax = (convertedTax * years) / 12n;
  const localIncomeTax = incomeTax / 10n;
  const irp = BigInt(input.irpTransfer);
  // 소득세법 시행령 제202조의2: 산출세액 x 연금계좌 입금액 / 퇴직소득금액.
  const deferredIncomeTax = income === 0n ? 0n : (incomeTax * irp) / income;
  const deferredLocalIncomeTax = deferredIncomeTax / 10n;
  // 징수액은 10원 미만을 버린다(국고금 관리법 제47조 제1항, 지방세기본법 제59조).
  const withheldIncomeTax = tenWon(incomeTax - deferredIncomeTax);
  // 지방세법 제103조의13: 원천징수하는 소득세의 10%를 특별징수한다.
  const withheldLocalIncomeTax = tenWon(withheldIncomeTax / 10n);
  return {
    ...base,
    status: "CALCULATED",
    serviceMonths,
    excludedMonths,
    serviceYears,
    serviceYearDeduction: deduction.toString(),
    convertedSalary: converted.toString(),
    convertedSalaryDeduction: convertedDeduction.toString(),
    taxBase: taxBase.toString(),
    convertedTax: convertedTax.toString(),
    incomeTax: incomeTax.toString(),
    localIncomeTax: localIncomeTax.toString(),
    deferredIncomeTax: deferredIncomeTax.toString(),
    deferredLocalIncomeTax: deferredLocalIncomeTax.toString(),
    withheldIncomeTax: withheldIncomeTax.toString(),
    withheldLocalIncomeTax: withheldLocalIncomeTax.toString(),
    cashPayout: (
      income -
      irp -
      withheldIncomeTax -
      withheldLocalIncomeTax
    ).toString(),
  };
}

/** 퇴직금 지급 확정 분개. 차변 퇴직급여, 대변 예수금/미지급퇴직금/IRP 이전 미지급금. */
export function severancePayoutPostingAmounts(tax: SeveranceTaxResult) {
  if (tax.status !== "CALCULATED")
    throw new Error("Severance tax is not calculated.");
  const withheld =
    BigInt(tax.withheldIncomeTax!) + BigInt(tax.withheldLocalIncomeTax!);
  return [
    { code: "5110", debit: tax.retirementIncome, credit: "0" },
    { code: "2300", debit: "0", credit: withheld.toString() },
    { code: "2210", debit: "0", credit: tax.cashPayout! },
    { code: "2220", debit: "0", credit: tax.irpTransfer },
  ].filter(({ debit, credit }) => debit !== "0" || credit !== "0");
}
