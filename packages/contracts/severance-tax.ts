import { z } from "zod";
import { workDate } from "./day-work";
import type { SeveranceIssue } from "./severance";

const won = z.string().regex(/^(0|[1-9]\d{0,15})$/);
const evidenceRef = z.string().trim().min(1).max(160);

export type SeveranceTaxInput = {
  /** 과세대상 퇴직소득금액(원). 비과세 퇴직소득은 포함하지 않는다. */
  retirementIncome: string;
  /** 근속 기산일(입사일). */
  hireDate: string;
  /** 마지막 재직일(퇴사일). */
  lastEmploymentDate: string;
  /** 퇴직급여 산정에서 제외한 근속기간. 시작일/종료일을 모두 센다. */
  serviceExclusions: { from: string; to: string }[];
  /** 연금계좌(IRP)로 이체/입금하는 금액(원). 과세이연 대상이다. */
  irpTransfer: string;
};

export type SeveranceTaxResult = {
  status: "CALCULATED" | "REVIEW_REQUIRED";
  issues: SeveranceIssue[];
  ruleVersion: string;
  retirementIncome: string;
  serviceMonths: number | null;
  excludedMonths: number | null;
  serviceYears: number | null;
  serviceYearDeduction: string | null;
  convertedSalary: string | null;
  convertedSalaryDeduction: string | null;
  taxBase: string | null;
  convertedTax: string | null;
  incomeTax: string | null;
  localIncomeTax: string | null;
  irpTransfer: string;
  deferredIncomeTax: string | null;
  deferredLocalIncomeTax: string | null;
  withheldIncomeTax: string | null;
  withheldLocalIncomeTax: string | null;
  cashPayout: string | null;
};

export const severancePayout = z.strictObject({
  payoutDate: workDate,
  irpTransfer: z
    .strictObject({
      amount: won.refine((value) => value !== "0"),
      evidenceRef,
    })
    .nullable(),
});
export type SeverancePayout = z.output<typeof severancePayout>;

export type SeveranceSettlement = SeverancePayout & {
  tax: SeveranceTaxResult;
  journalId: string;
  journalNo: string;
  settledAt: string;
};
