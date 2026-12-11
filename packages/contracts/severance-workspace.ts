import { z } from "zod";
import { severanceEvidence, type SeveranceResult } from "./severance";
import { severancePayout, type SeveranceSettlement } from "./severance-tax";

const money = z.string().regex(/^(0|[1-9][0-9]{0,15})$/);
const doc = z.string().trim().min(1).max(160);
const wage = {
  from: z.iso.date(),
  to: z.iso.date(),
  amount: money,
  evidenceRef: doc,
};
export const severanceDraftEvidence = z.strictObject({
  ...severanceEvidence.shape,
  wagePeriods: z
    .array(
      z.discriminatedUnion("source", [
        z.strictObject({
          ...wage,
          source: z.literal("PAYROLL"),
          payrollRunId: z.uuid(),
          unpaidWage: z
            .strictObject({ amount: money, evidenceRef: doc })
            .optional(),
        }),
        z.strictObject({ ...wage, source: z.literal("DIRECT") }),
      ]),
    )
    .max(24),
});
const target = { requestId: z.uuid(), caseId: z.uuid() };
const rowVersion = z.number().int().positive();
export const severanceCommand = z.discriminatedUnion("action", [
  z.strictObject({
    ...target,
    action: z.literal("calculate"),
    rowVersion: rowVersion.nullable(),
    evidence: severanceDraftEvidence,
  }),
  z.strictObject({
    ...target,
    action: z.literal("finalize"),
    rowVersion,
    reviewed: z.literal(true),
  }),
  z.strictObject({
    ...target,
    action: z.literal("settle"),
    rowVersion,
    reviewed: z.literal(true),
    payout: severancePayout,
  }),
]);
export type SeveranceDraftEvidence = z.output<typeof severanceDraftEvidence>;
export type SeverancePayrollOrigin = {
  id: string;
  month: string;
  gross: string;
  finalizedAt: string;
};
export type SeveranceStoredDraft = {
  evidence: SeveranceDraftEvidence;
  result: SeveranceResult;
  hireDate: string;
  retiredOn: string;
  sourceVersion: string;
  payrollOrigins: SeverancePayrollOrigin[];
};
export type SeveranceWorkspace = {
  page: number;
  pageSize: number;
  total: number;
  hasNext: boolean;
  cases: {
    id: string;
    employeeNo: string;
    employeeName: string;
    orgName: string;
    retiredOn: string;
  }[];
  detail: null | {
    caseId: string;
    employeeNo: string;
    employeeName: string;
    orgName: string;
    hireDate: string;
    retiredOn: string;
    window: null | { periodStart: string; periodEnd: string };
    payroll: SeverancePayrollOrigin[];
    draft: null | {
      id: string;
      rowVersion: number;
      evidence: SeveranceDraftEvidence;
      result: SeveranceResult;
      finalizedAt: string | null;
      settlement: SeveranceSettlement | null;
    };
  };
};
