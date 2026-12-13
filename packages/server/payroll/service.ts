import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  gte,
} from "drizzle-orm";
import { z } from "zod";
import {
  payrollCommand,
  payrollEmployeeNo,
  payrollMonth,
  type PayrollBenefit,
  type PayrollCommand,
  type PayrollRegister,
  type PayrollRegisterRow,
  type PayrollSalaryBasis,
  type PayrollSnapshot,
  type PayrollStatement,
  type PayrollView,
} from "../../contracts/payroll";
import type { ExecutionContext } from "../../core/authz";
import type {
  PayrollInsuranceEvidence,
  PayrollInsuranceNotice,
} from "../../contracts/payroll-insurance";
import { businessDate } from "../../core/time-zone";
import { monthEnd, totals } from "../../core/day-work";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  auditEvents,
  dayWorkClosures,
  employees,
  organizations,
} from "../db/schema";
import {
  approvalActor,
  approvalWrite,
  command,
  digest,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { payrollItems, payrollRuns } from "./tables";
import { calculateAmounts, wholeWonSalary } from "./calculation";
import { postPayrollAccrual } from "../finance/service";
import { assertFinancePostingOpen } from "../finance/posting-period";
import { financePeriods } from "../finance/tables";
import { benefitRequests } from "../benefits/tables";
import { quoteWithholding, withholdingSourceForDate } from "./withholding";
import { payrollRegimeBasis } from "./regime-basis";
import {
  readSalaryBasis,
  salaryBasisChanged,
  salaryEvidenceInScope,
  salaryScopeIssue,
  verifySalaryBasis,
} from "./salary-basis";
import { readPayDateSuggestion } from "./pay-schedule";
import { currentInsuranceNotices, saveInsuranceNotice } from "./insurance";
import {
  localIncomeTax,
  localIncomeTaxRule,
  localIncomeTaxSource,
  nonTaxableAmount,
  payrollDefaultAccounts,
  payrollJournalLines,
} from "../../core/payroll-tax";
import type {
  LocalIncomeTaxEvidence,
  WithholdingEvidence,
} from "../../contracts/payroll-withholding";
import { financeAccounts } from "../db/schema";
import { payrollAccountTypes } from "../finance/service";
import {
  taxProfileAt,
  taxProfileScopeIssue,
  taxProfileSummary,
} from "../payroll-tax-profiles/service";

import {
  requireManager,
  payrollForbidden as forbidden,
  type PayrollActor as Actor,
} from "./access";
import { conflict, invalid, notFound } from "../errors";
const staffFields = {
  id: employees.id,
  orgId: employees.orgId,
  employeeNo: employees.employeeNo,
  name: employees.name,
  monthlySalary: employees.monthlySalary,
  hireDate: employees.hireDate,
  retiredOn: employees.retiredOn,
};
type Staff = Pick<typeof employees.$inferSelect, keyof typeof staffFields>;
type Run = typeof payrollRuns.$inferSelect;
type TaxProfile = Awaited<ReturnType<typeof taxProfileAt>>;
const profileTaxReason = "과세 프로필 기준 국세청 근로소득 간이세액표";
const localTaxReason = "지방소득세 특별징수(소득세의 10%)";

// 확정 전 계산분이 과세 프로필을 썼다면 같은 지급일의 현재 프로필과 비교한다.
const taxProfileForRun = (tx: ApprovalTx, person: Staff, run?: Run | null) =>
  run && !run.finalizedAt && run.snapshot.withholdingEvidence?.taxProfileId
    ? taxProfileAt(tx, person.id, run.snapshot.payDate)
    : Promise.resolve(undefined);
type Closure = Pick<
  typeof dayWorkClosures.$inferSelect,
  "version" | "closedAt"
>;

async function personForPayroll(
  tx: ApprovalTx,
  actor: Actor,
  employeeNo: string,
  write: boolean,
) {
  if (actor.dataScope === "ORG" && !actor.orgId) throw forbidden();
  const query = tx
    .select(staffFields)
    .from(employees)
    .where(
      and(
        eq(employees.employeeNo, employeeNo),
        isNull(employees.deletedAt),
        actor.dataScope === "ORG" && actor.orgId
          ? eq(employees.orgId, actor.orgId)
          : undefined,
      ),
    );
  const [person] = await (write ? query.for("update") : query);
  if (!person) throw notFound("급여 처리 범위에 해당 사원이 없습니다.");
  return person;
}

const forRun = (employeeId: string, month: string) =>
  and(eq(payrollRuns.employeeId, employeeId), eq(payrollRuns.month, month));

const afterRetirementMonth = (retiredOn: string | null, month: string) =>
  retiredOn !== null && month > retiredOn.slice(0, 7);

const forClosure = (person: { id: string; orgId: string }, month: string) =>
  and(
    eq(dayWorkClosures.orgId, person.orgId),
    eq(dayWorkClosures.employeeId, person.id),
    eq(dayWorkClosures.month, month),
  );

async function benefitsForPayroll(
  tx: ApprovalTx,
  person: { id: string; orgId: string },
  month: string,
): Promise<PayrollBenefit[]> {
  return (
    (await payrollBenefits(tx, person.orgId, [person.id], month)).get(
      person.id,
    ) ?? []
  );
}

async function payrollBenefits(
  tx: ApprovalTx,
  orgId: string,
  employeeIds: string[],
  month: string,
) {
  const grouped = new Map<string, PayrollBenefit[]>();
  if (!employeeIds.length) return grouped;
  const benefits = await tx
    .select({
      id: benefitRequests.id,
      employeeId: benefitRequests.employeeId,
      rowVersion: benefitRequests.rowVersion,
      name: benefitRequests.benefitName,
      kind: benefitRequests.payrollKind,
      amount: benefitRequests.approvedAmount,
    })
    .from(benefitRequests)
    .where(
      and(
        inArray(benefitRequests.employeeId, employeeIds),
        eq(benefitRequests.orgId, orgId),
        eq(benefitRequests.status, "APPROVED"),
        eq(benefitRequests.payrollMonth, month),
      ),
    )
    .orderBy(asc(benefitRequests.id));
  for (const { kind, amount, employeeId, ...benefit } of benefits) {
    if (!kind || amount === null)
      throw conflict(
        "복리후생 급여 반영 내역을 확인하세요.",
        "PAYROLL_CONFLICT",
      );
    const lines = grouped.get(employeeId) ?? [];
    lines.push({ ...benefit, kind, amount: amount.toString() });
    grouped.set(employeeId, lines);
  }
  return grouped;
}

const benefitVersion = (benefits: PayrollBenefit[]) =>
  digest(
    benefits.map(({ id, rowVersion, name, kind, amount }) => [
      id,
      rowVersion,
      name,
      kind,
      amount,
    ]),
  );

function statement(
  run: typeof payrollRuns.$inferSelect | undefined,
): PayrollStatement | null {
  if (!run) return null;
  const {
    employeeNo,
    employeeName,
    payDate,
    attendance,
    amounts,
    gross,
    deductions,
    net,
  } = run.snapshot;
  return {
    employeeNo,
    employeeName,
    payDate,
    attendance,
    amounts,
    gross,
    deductions,
    net,
    month: run.month,
    status: run.finalizedAt ? "finalized" : "calculated",
    rowVersion: run.rowVersion,
  };
}

function draftIssue(
  run: Run,
  person: Staff,
  closure: Closure,
  benefits: PayrollBenefit[],
  insuranceNotices: PayrollInsuranceNotice[],
  salaryBasis: PayrollSalaryBasis,
  taxProfile?: TaxProfile,
) {
  if (!run.snapshot.statutoryVerification)
    return "법정 공제 검증 근거를 입력하고 다시 계산하세요.";
  const evidence = run.snapshot.withholdingEvidence;
  if (
    evidence &&
    evidence.sourceSha256 !==
      withholdingSourceForDate(run.snapshot.payDate)?.sourceSha256
  )
    return "간이세액표 버전이 변경되었습니다. 다시 조회하고 계산하세요.";
  if (
    evidence?.taxProfileId &&
    (taxProfile?.id !== evidence.taxProfileId ||
      taxProfile.rowVersion !== evidence.taxProfileRowVersion)
  )
    return "과세 프로필이 변경되었습니다. 다시 계산하세요.";
  if (benefitVersion(run.snapshot.benefits ?? []) !== benefitVersion(benefits))
    return "복리후생 급여 반영 내역이 변경되었습니다. 다시 계산하세요.";
  if (
    run.snapshot.insuranceEvidence?.some(
      ({ notice }) =>
        !insuranceNotices.some((current) => current.id === notice.id),
    )
  )
    return "사회보험 고지가 변경되었습니다. 다시 계산하세요.";
  if (
    run.snapshot.attendance.version !== closure.version ||
    run.snapshot.attendance.closedAt !== closure.closedAt.toISOString() ||
    (run.snapshot.salaryBasisEvidence
      ? salaryBasisChanged(run.snapshot.salaryBasisEvidence, salaryBasis)
      : run.snapshot.amounts[0].amount !== wholeWonSalary(person.monthlySalary))
  )
    return "근태 마감 또는 월 기본급이 변경되었습니다. 다시 계산하세요.";
  return null;
}

const registerFilter = z.object({
  month: payrollMonth,
  orgId: z.uuid().optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  closedOnly: z.enum(["0", "1"]).default("0"),
});
const registerSize = 20;

export async function registerOrg(tx: ApprovalTx, actor: Actor, orgId: string) {
  if (actor.dataScope === "ORG" && orgId !== actor.orgId) throw forbidden();
  const [org] = await tx
    .select({
      id: organizations.id,
      code: organizations.code,
      name: organizations.name,
    })
    .from(organizations)
    .where(eq(organizations.id, orgId));
  if (!org) throw notFound("급여 처리 조직을 찾을 수 없습니다.");
  return org;
}

export async function readPayrollRegister(
  ctx: ExecutionContext,
  params: URLSearchParams,
): Promise<PayrollRegister> {
  const parsed = registerFilter.safeParse(Object.fromEntries(params));
  if (!parsed.success) throw invalid("급여 귀속월과 조직을 확인하세요.");
  const { month, orgId, page, closedOnly } = parsed.data;
  return db.transaction(async (tx) => {
    const actor = await approvalActor(tx, ctx);
    requireManager(ctx, actor);
    if (actor.dataScope === "ORG" && !actor.orgId) throw forbidden();
    if (orgId) await registerOrg(tx, actor, orgId);
    const choices = await tx
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(
        actor.dataScope === "ORG" && actor.orgId
          ? eq(organizations.id, actor.orgId)
          : undefined,
      )
      .orderBy(asc(organizations.name), asc(organizations.id));
    const result: PayrollRegister = {
      organizations: choices,
      rows: [],
      month,
      orgId: orgId ?? null,
      page,
      hasNext: false,
      financeClosed: false,
    };
    if (!orgId) return result;
    const [period] = await tx
      .select({ closedAt: financePeriods.closedAt })
      .from(financePeriods)
      .where(eq(financePeriods.month, month));
    const people = await tx
      .select({
        person: staffFields,
        closure: {
          version: dayWorkClosures.version,
          closedAt: dayWorkClosures.closedAt,
        },
        run: payrollRuns,
      })
      .from(employees)
      .leftJoin(
        dayWorkClosures,
        and(
          eq(dayWorkClosures.employeeId, employees.id),
          eq(dayWorkClosures.orgId, orgId),
          eq(dayWorkClosures.month, month),
        ),
      )
      .leftJoin(
        payrollRuns,
        and(
          eq(payrollRuns.employeeId, employees.id),
          eq(payrollRuns.orgId, orgId),
          eq(payrollRuns.month, month),
        ),
      )
      .where(
        and(
          or(
            eq(employees.orgId, orgId),
            actor.dataScope === "ALL"
              ? isNotNull(payrollRuns.finalizedAt)
              : undefined,
          ),
          isNull(employees.deletedAt),
          or(
            and(
              lte(employees.hireDate, monthEnd(month + "-01")),
              or(
                isNull(employees.retiredOn),
                gte(employees.retiredOn, month + "-01"),
              ),
            ),
            eq(payrollRuns.orgId, orgId),
          ),
          closedOnly === "1" ? isNotNull(dayWorkClosures.closedAt) : undefined,
        ),
      )
      .orderBy(asc(employees.employeeNo))
      .limit(registerSize + 1)
      .offset((page - 1) * registerSize);
    const shown = people.slice(0, registerSize);
    const benefits = await payrollBenefits(
      tx,
      orgId,
      shown
        .filter(({ run, closure }) => closure && run && !run.finalizedAt)
        .map(({ person }) => person.id),
      month,
    );
    const insuranceNotices = await currentInsuranceNotices(
      tx,
      orgId,
      shown
        .filter(
          ({ run }) =>
            run && !run.finalizedAt && run.snapshot.insuranceEvidence?.length,
        )
        .map(({ person }) => person.id),
      month,
    );
    result.hasNext = people.length > registerSize;
    result.financeClosed = Boolean(period?.closedAt);
    const rows: PayrollRegisterRow[] = [];
    for (const { person, closure, run } of shown) {
      const scopedOrg = actor.dataScope === "ORG" ? orgId : undefined;
      const salaryBasis =
        !run?.finalizedAt || scopedOrg
          ? await readSalaryBasis(tx, person, month, scopedOrg)
          : undefined;
      const outside =
        scopedOrg &&
        ((salaryBasis?.status === "blocked" &&
          salaryBasis.reason === salaryScopeIssue) ||
          !(await salaryEvidenceInScope(
            tx,
            run?.snapshot.salaryBasisEvidence,
            scopedOrg,
          )));
      if (outside) {
        rows.push({
          employeeNo: person.employeeNo,
          employeeName: person.name,
          attendanceClosed: false,
          status: "blocked",
          issue: salaryScopeIssue,
          statement: null,
          statutoryVerification: null,
          salaryBasis: { status: "blocked", reason: salaryScopeIssue },
        });
        continue;
      }
      let status: PayrollRegisterRow["status"] = "blocked";
      let issue: string | null = null;
      if (run?.finalizedAt) status = "finalized";
      else if (afterRetirementMonth(person.retiredOn, month))
        issue = "퇴직월 이후의 급여는 처리할 수 없습니다.";
      else if (!closure) issue = "해당 사원의 월 근태를 먼저 마감하세요.";
      else if (!run && salaryBasis?.status === "blocked")
        issue = salaryBasis.reason;
      else if (!run) status = "uncalculated";
      else {
        issue = draftIssue(
          run,
          person,
          closure,
          benefits.get(person.id) ?? [],
          insuranceNotices.get(person.id) ?? [],
          salaryBasis!,
          await taxProfileForRun(tx, person, run),
        );
        status = issue ? "stale" : "ready";
      }
      rows.push({
        employeeNo: person.employeeNo,
        employeeName: person.name,
        attendanceClosed: Boolean(closure),
        status,
        issue,
        statement: statement(run ?? undefined),
        statutoryVerification: run?.snapshot.statutoryVerification ?? null,
        salaryBasis: run?.finalizedAt ? undefined : salaryBasis,
        salaryBasisEvidence: run?.snapshot.salaryBasisEvidence,
        withholdingEvidence: run?.snapshot.withholdingEvidence,
        insuranceEvidence: run?.snapshot.insuranceEvidence,
        workRegimes: run?.snapshot.workRegimes,
      });
    }
    result.rows = rows;
    if (shown.length)
      await tx.insert(auditEvents).values({
        actorId: actor.id,
        action: "payroll.sensitive_read",
        correlationId: ctx.correlationId,
        outcome: "SUCCESS",
        subjectIds: shown.map(({ person }) => person.id),
        source: "web",
      });
    return result;
  });
}

async function lockPayrollInputs(
  tx: ApprovalTx,
  person: Staff,
  month: string,
  rowVersion: number | null,
  scopedOrg?: string,
) {
  const [run] = await tx
    .select()
    .from(payrollRuns)
    .where(forRun(person.id, month))
    .for("update");
  if (run?.orgId && run.orgId !== person.orgId) throw forbidden();
  const salaryBasis = await readSalaryBasis(tx, person, month, scopedOrg);
  if (
    scopedOrg &&
    ((salaryBasis.status === "blocked" &&
      salaryBasis.reason === salaryScopeIssue) ||
      !(await salaryEvidenceInScope(
        tx,
        run?.snapshot.salaryBasisEvidence,
        scopedOrg,
      )))
  )
    throw forbidden();
  if (run?.finalizedAt)
    throw conflict("이미 확정한 급여입니다.", "PAYROLL_CONFLICT");
  if (afterRetirementMonth(person.retiredOn, month))
    throw conflict(
      "퇴직월 이후의 급여는 처리할 수 없습니다.",
      "PAYROLL_CONFLICT",
    );
  if ((run?.rowVersion ?? null) !== rowVersion)
    throw conflict(
      "급여 결과가 변경되었습니다. 다시 조회하세요.",
      "PAYROLL_CONFLICT",
    );
  const [closure] = await tx
    .select()
    .from(dayWorkClosures)
    .where(forClosure(person, month))
    .for("share");
  if (!closure)
    throw conflict(
      "해당 사원의 월 근태를 먼저 마감하세요.",
      "PAYROLL_CONFLICT",
    );
  return {
    run,
    closure,
    benefits: await benefitsForPayroll(tx, person, month),
    salaryBasis,
    insuranceNotices:
      (await currentInsuranceNotices(tx, person.orgId, [person.id], month)).get(
        person.id,
      ) ?? [],
    taxProfile: await taxProfileForRun(tx, person, run),
  };
}

function validateFinalization(
  {
    run,
    closure,
    benefits,
    insuranceNotices,
    salaryBasis,
    taxProfile,
  }: Awaited<ReturnType<typeof lockPayrollInputs>>,
  person: Staff,
) {
  if (!run) throw conflict("급여를 계산하고 검토하세요.", "PAYROLL_CONFLICT");
  const issue = draftIssue(
    run,
    person,
    closure,
    benefits,
    insuranceNotices,
    salaryBasis,
    taxProfile,
  );
  if (issue) throw conflict(issue);
  return run;
}

async function finalizeRun(tx: ApprovalTx, ctx: ExecutionContext, run: Run) {
  const { gross, deductions, net } = run.snapshot;
  await postPayrollAccrual(tx, ctx, {
    id: run.id,
    postingDate: monthEnd(run.month + "-01"),
    description: run.month + " 급여 확정",
    gross,
    deduction: deductions,
    net,
    lines: run.snapshot.amounts,
  });
  await tx
    .update(payrollRuns)
    .set({ finalizedAt: new Date(), rowVersion: run.rowVersion + 1 })
    .where(eq(payrollRuns.id, run.id));
  return { id: run.id };
}

async function employeeStep<T>(employeeNo: string, step: () => Promise<T>) {
  try {
    return await step();
  } catch (error) {
    if (!(error instanceof ApiError) || error.status === 403) throw error;
    throw new ApiError(
      error.status,
      error.code,
      employeeNo + " / " + error.message,
    );
  }
}

async function finalizeBatch(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  actor: Actor,
  data: Extract<PayrollCommand, { action: "finalizeBatch" }>,
) {
  await registerOrg(tx, actor, data.orgId);
  const people = await tx
    .select(staffFields)
    .from(employees)
    .where(
      and(
        eq(employees.orgId, data.orgId),
        isNull(employees.deletedAt),
        inArray(
          employees.employeeNo,
          data.rows.map((row) => row.employeeNo),
        ),
      ),
    )
    .orderBy(asc(employees.id))
    .for("update");
  if (people.length !== data.rows.length)
    throw notFound("급여 처리 조직의 직원만 선택하세요.");
  const versions = new Map(
    data.rows.map((row) => [row.employeeNo, row.rowVersion]),
  );
  return command(
    tx,
    ctx,
    actor,
    "payroll.finalizeBatch",
    data.requestId,
    data,
    async () => {
      const pending: { employeeNo: string; run: Run }[] = [];
      for (const person of people) {
        const run = await employeeStep(person.employeeNo, async () => {
          const inputs = await lockPayrollInputs(
            tx,
            person,
            data.month,
            versions.get(person.employeeNo)!,
            actor.dataScope === "ORG" ? person.orgId : undefined,
          );
          return validateFinalization(inputs, person);
        });
        pending.push({ employeeNo: person.employeeNo, run });
      }
      await assertFinancePostingOpen(tx, monthEnd(data.month + "-01"));
      for (const { employeeNo, run } of pending)
        await employeeStep(employeeNo, () => finalizeRun(tx, ctx, run));
      const finalizedIds = pending.map(({ run }) => run.id);
      await tx.insert(auditEvents).values({
        actorId: actor.id,
        action: "payroll.finalizeBatch.rows",
        correlationId: ctx.correlationId,
        outcome: "SUCCESS",
        subjectIds: finalizedIds,
        changedFields: ["payrollStatus"],
        source: "web",
      });
      return { id: data.requestId, finalizedIds };
    },
    ["payrollStatus"],
  );
}

export async function readPayroll(
  ctx: ExecutionContext,
  params: URLSearchParams,
): Promise<PayrollView> {
  const month = payrollMonth.safeParse(params.get("month"));
  const mode = params.get("mode");
  if (!month.success || (mode !== "manage" && mode !== "self"))
    throw invalid("급여 귀속월과 조회 구분을 확인하세요.");
  return db.transaction(async (tx) => {
    const actor = await approvalActor(tx, ctx);
    if (mode === "self") {
      requireGrant(ctx, actor, "payroll.self");
      if (!actor.employeeId) throw forbidden();
      const [run] = await tx
        .select()
        .from(payrollRuns)
        .where(
          and(
            forRun(actor.employeeId, month.data),
            isNotNull(payrollRuns.finalizedAt),
          ),
        );
      const own = await taxProfileAt(
        tx,
        actor.employeeId,
        businessDate(new Date()),
      );
      return {
        mode,
        statement: statement(run),
        taxProfile: own ? taxProfileSummary(own) : null,
      };
    }
    requireManager(ctx, actor);
    const no = payrollEmployeeNo.safeParse(params.get("employeeNo"));
    if (!no.success) throw invalid("사번을 입력하세요.");
    const person = await personForPayroll(tx, actor, no.data, false);
    const [closure] = await tx
      .select({ version: dayWorkClosures.version, days: dayWorkClosures.days })
      .from(dayWorkClosures)
      .where(forClosure(person, month.data));
    const items = await tx
      .select({
        code: payrollItems.code,
        name: payrollItems.name,
        kind: payrollItems.kind,
        enabled: payrollItems.enabled,
        rowVersion: payrollItems.rowVersion,
        accountCode: payrollItems.accountCode,
        nonTaxable: payrollItems.nonTaxable,
      })
      .from(payrollItems)
      .where(eq(payrollItems.orgId, person.orgId))
      .orderBy(asc(payrollItems.code));
    const [run] = await tx
      .select()
      .from(payrollRuns)
      .where(
        and(
          forRun(person.id, month.data),
          or(
            eq(payrollRuns.orgId, person.orgId),
            actor.dataScope === "ALL"
              ? isNotNull(payrollRuns.finalizedAt)
              : undefined,
          ),
        ),
      );
    const scopedOrg = actor.dataScope === "ORG" ? person.orgId : undefined;
    const salaryBasis =
      !run?.finalizedAt || scopedOrg
        ? await readSalaryBasis(tx, person, month.data, scopedOrg)
        : undefined;
    if (
      scopedOrg &&
      ((salaryBasis?.status === "blocked" &&
        salaryBasis.reason === salaryScopeIssue) ||
        !(await salaryEvidenceInScope(
          tx,
          run?.snapshot.salaryBasisEvidence,
          scopedOrg,
        )))
    )
      return {
        mode,
        employeeNo: person.employeeNo,
        employeeName: person.name,
        monthlySalary: null,
        salaryBasis: { status: "blocked", reason: salaryScopeIssue },
        attendanceClosed: false,
        afterRetirementMonth: afterRetirementMonth(
          person.retiredOn,
          month.data,
        ),
        statutoryVerification: null,
        benefits: [],
        items: [],
        statement: null,
      };
    await tx.insert(auditEvents).values({
      actorId: actor.id,
      action: "payroll.sensitive_read",
      correlationId: ctx.correlationId,
      outcome: "SUCCESS",
      subjectIds: [person.id],
      source: "web",
    });
    const suggestedPayDate = await readPayDateSuggestion(
      tx,
      person.orgId,
      month.data,
    );
    const profile = await taxProfileAt(
      tx,
      person.id,
      run?.snapshot.payDate ??
        suggestedPayDate?.payDate ??
        monthEnd(month.data + "-01"),
    );
    return {
      mode,
      employeeNo: person.employeeNo,
      employeeName: person.name,
      monthlySalary: scopedOrg
        ? salaryBasis?.status === "single"
          ? salaryBasis.suggestedAmount
          : null
        : person.monthlySalary,
      salaryBasis: run?.finalizedAt ? undefined : salaryBasis,
      salaryBasisEvidence: run?.snapshot.salaryBasisEvidence,
      suggestedPayDate,
      attendanceClosed: Boolean(closure),
      afterRetirementMonth: afterRetirementMonth(person.retiredOn, month.data),
      statutoryVerification: run?.snapshot.statutoryVerification ?? null,
      withholdingEvidence: run?.snapshot.withholdingEvidence,
      localIncomeTaxEvidence: run?.snapshot.localIncomeTaxEvidence,
      taxProfile:
        profile && (!scopedOrg || profile.orgId === scopedOrg)
          ? taxProfileSummary(profile)
          : null,
      insuranceEvidence: run?.snapshot.insuranceEvidence,
      insuranceNotices:
        (
          await currentInsuranceNotices(
            tx,
            person.orgId,
            [person.id],
            month.data,
          )
        ).get(person.id) ?? [],
      workRegimes: run
        ? run.snapshot.workRegimes
        : closure
          ? payrollRegimeBasis(closure.days)
          : undefined,
      benefits: run?.finalizedAt
        ? (run.snapshot.benefits ?? [])
        : await benefitsForPayroll(tx, person, month.data),
      items,
      statement: statement(run),
    };
  });
}

export async function writePayroll(ctx: ExecutionContext, input: unknown) {
  const parsed = payrollCommand.safeParse(input);
  if (!parsed.success)
    throw invalid(
      "급여 입력 내용을 확인하세요. 계산에는 법정 공제 검증 근거, 확정에는 검토 확인이 필요합니다.",
    );
  const data = parsed.data;
  const action = "payroll." + data.action;
  return approvalWrite(ctx, action, async (tx, actor) => {
    requireManager(ctx, actor, true);
    if (data.action === "finalizeBatch")
      return finalizeBatch(tx, ctx, actor, data);
    const person = await personForPayroll(tx, actor, data.employeeNo, true);
    const requested =
      data.action === "calculate" ? data.withholding : undefined;
    const selected = requested && "inputs" in requested ? requested : undefined;
    const fromProfile =
      requested && "source" in requested ? requested : undefined;
    const quote =
      selected && data.action === "calculate"
        ? quoteWithholding(data.payDate, selected.inputs)
        : undefined;
    if (
      quote &&
      selected &&
      (quote.incomeTax !== selected.expectedTax ||
        quote.sourceSha256 !== selected.sourceSha256)
    )
      throw conflict(
        "간이세액 결과가 변경되었습니다. 다시 조회하고 계산하세요.",
        "PAYROLL_CONFLICT",
      );
    const manualEvidence: WithholdingEvidence | undefined =
      quote && selected
        ? {
            itemCode: selected.itemCode,
            incomeTax: quote.incomeTax,
            rate: quote.rate,
            effectiveFrom: quote.effectiveFrom,
            sourceSha256: quote.sourceSha256,
            sourceUrl: quote.sourceUrl,
            source: "manual",
            ...(selected.overrideReason
              ? { overrideReason: selected.overrideReason }
              : {}),
          }
        : undefined;
    let withholdingEvidence = manualEvidence;
    const recorded =
      data.action === "calculate"
        ? {
            ...data,
            withholding: manualEvidence
              ? {
                  ...manualEvidence,
                  localTaxItemCode: selected?.localTaxItemCode,
                }
              : data.withholding,
          }
        : data;
    return command(
      tx,
      ctx,
      actor,
      action,
      data.requestId,
      recorded,
      async () => {
        if (data.action === "saveInsuranceNotice")
          return saveInsuranceNotice(tx, actor, person, data);
        if (data.action === "saveItem") {
          const key = and(
            eq(payrollItems.orgId, person.orgId),
            eq(payrollItems.code, data.code),
          );
          const [item] = await tx
            .select()
            .from(payrollItems)
            .where(key)
            .for("update");
          if ((item?.rowVersion ?? null) !== data.rowVersion)
            throw conflict(
              "급여 항목의 기준이 변경되었습니다. 다시 조회하세요.",
              "PAYROLL_CONFLICT",
            );
          const accountCode =
            data.accountCode === undefined
              ? (item?.accountCode ?? null)
              : data.accountCode;
          const nonTaxable =
            data.nonTaxable === undefined
              ? (item?.nonTaxable ?? null)
              : data.nonTaxable;
          if (nonTaxable && data.kind !== "earning")
            throw invalid("비과세 구분은 지급 항목에만 지정하세요.");
          if (accountCode) {
            const [account] = await tx
              .select()
              .from(financeAccounts)
              .where(eq(financeAccounts.code, accountCode))
              .for("share");
            if (
              !account?.active ||
              account.code === payrollDefaultAccounts.payable ||
              !payrollAccountTypes[
                data.kind === "earning" ? "earning" : "deduction"
              ].includes(account.type)
            )
              throw invalid(
                "지급 항목은 사용 중인 비용 계정을, 공제 항목은 미지급급여(2200)가 아닌 사용 중인 부채/자산 계정을 지정하세요.",
              );
          }
          const values = {
            name: data.name,
            kind: data.kind,
            enabled: data.enabled,
            accountCode,
            nonTaxable,
          };
          if (item) {
            await tx
              .update(payrollItems)
              .set({ ...values, rowVersion: item.rowVersion + 1 })
              .where(key);
            return { id: item.id };
          }
          const [created] = await tx
            .insert(payrollItems)
            .values({ orgId: person.orgId, code: data.code, ...values })
            .onConflictDoNothing()
            .returning({ id: payrollItems.id });
          if (!created)
            throw conflict(
              "이미 등록된 급여 항목입니다. 다시 조회하세요.",
              "PAYROLL_CONFLICT",
            );
          return created;
        }

        const key = forRun(person.id, data.month);
        const inputs = await lockPayrollInputs(
          tx,
          person,
          data.month,
          data.rowVersion,
          actor.dataScope === "ORG" ? person.orgId : undefined,
        );
        if (data.action === "finalize")
          return finalizeRun(tx, ctx, validateFinalization(inputs, person));

        const { run, closure, benefits, insuranceNotices, salaryBasis } =
          inputs;
        if (
          data.month < person.hireDate.slice(0, 7) ||
          data.month > businessDate(new Date()).slice(0, 7) ||
          data.payDate < data.month + "-01"
        )
          throw invalid(
            "입사월부터 현재월 사이의 귀속월과 귀속월 이후의 지급일을 입력하세요.",
          );
        const salaryBasisEvidence = verifySalaryBasis(salaryBasis, data);

        const items = await tx
          .select()
          .from(payrollItems)
          .where(
            and(
              eq(payrollItems.orgId, person.orgId),
              eq(payrollItems.enabled, true),
            ),
          )
          .for("share");
        const monthly = totals(closure.days);
        const selections = data.insurance ?? [];
        const usedCodes = new Set(data.amounts.map(({ code }) => code));
        const taxItemCode = selected?.itemCode ?? fromProfile?.itemCode;
        const localItemCode =
          selected?.localTaxItemCode ?? fromProfile?.localTaxItemCode;
        const statutoryItem = (code: string) =>
          items.some(
            (item) => item.code === code && item.kind === "statutoryDeduction",
          );
        if (
          taxItemCode &&
          (!statutoryItem(taxItemCode) ||
            usedCodes.has(taxItemCode) ||
            (localItemCode &&
              (!statutoryItem(localItemCode) ||
                localItemCode === taxItemCode ||
                usedCodes.has(localItemCode))))
        )
          throw invalid(
            "사용 중인 소득세와 지방소득세 항목을 서로 다르게 지정하고 같은 항목의 수기 금액을 제거하세요.",
          );
        if (taxItemCode) usedCodes.add(taxItemCode);
        if (localItemCode) usedCodes.add(localItemCode);
        const scoped = actor.dataScope === "ORG" ? person.orgId : undefined;
        const found = await taxProfileAt(tx, person.id, data.payDate);
        if (fromProfile && found && scoped && found.orgId !== scoped)
          throw conflict(taxProfileScopeIssue);
        const profile =
          found && (!scoped || found.orgId === scoped) ? found : undefined;
        if (fromProfile && !profile)
          throw conflict(
            "지급일에 효력이 있는 과세 프로필이 없습니다. 과세 프로필을 등록하거나 간이세액을 직접 조회하세요.",
            "PAYROLL_CONFLICT",
          );
        if (
          selected &&
          profile &&
          (selected.inputs.familyCount !== profile.familyCount ||
            selected.inputs.eligibleChildren !== profile.eligibleChildren ||
            selected.inputs.rate !== profile.rate) &&
          !selected.overrideReason
        )
          throw invalid(
            "과세 프로필과 다른 공제대상가족 수, 자녀 수, 원천징수 비율로 계산하려면 변경 사유를 입력하세요.",
          );
        if (withholdingEvidence && profile)
          withholdingEvidence = {
            ...withholdingEvidence,
            taxProfileId: profile.id,
            taxProfileRowVersion: profile.rowVersion,
          };
        const appliedNotices = new Set<string>();
        const insuranceEvidence: PayrollInsuranceEvidence[] = [];
        for (const { noticeId, itemCode } of selections) {
          const notice = insuranceNotices.find(
            (entry) => entry.id === noticeId,
          );
          if (!notice)
            throw conflict(
              "현재 사회보험 고지가 변경되었습니다. 다시 조회하고 계산하세요.",
              "PAYROLL_CONFLICT",
            );
          if (
            appliedNotices.has(noticeId) ||
            usedCodes.has(itemCode) ||
            !items.some(
              ({ code, kind }) =>
                code === itemCode && kind === "statutoryDeduction",
            )
          )
            throw invalid(
              "보험 고지는 사용 중인 공제 항목에 중복 없이 반영하세요.",
            );
          appliedNotices.add(noticeId);
          usedCodes.add(itemCode);
          insuranceEvidence.push({ itemCode, notice });
        }
        const manualStatutory = data.amounts.some(({ code }) =>
          items.some(
            (item) => item.code === code && item.kind === "statutoryDeduction",
          ),
        );
        if (
          ((!taxItemCode && !insuranceEvidence.length) || manualStatutory) &&
          !data.statutoryVerification
        )
          throw invalid("수기 법정 공제 검증 근거를 입력하세요.");
        const insuranceLines = insuranceEvidence.flatMap(
          ({ itemCode, notice }) =>
            notice.totalAmount !== "0"
              ? [
                  {
                    code: itemCode,
                    amount: notice.totalAmount,
                    reason: "사회보험 고지 반영",
                  },
                ]
              : [],
        );
        const baseReason =
          salaryBasisEvidence.method === "single"
            ? "적용일 기준 월 기본급"
            : "확인한 월중 기본급";
        const catalog = new Map(items.map((item) => [item.code, item]));
        if (fromProfile && profile) {
          // 공제 전 지급 합계에서 비과세 식대를 뺀 금액이 간이세액표 과세 월급이다.
          const draft = calculateAmounts(
            salaryBasisEvidence.baseAmount,
            [...data.amounts, ...insuranceLines],
            items,
            benefits,
            baseReason,
          );
          const nonTaxable = nonTaxableAmount(
            draft.amounts.map((line) => ({
              ...line,
              nonTaxable: catalog.get(line.code)?.nonTaxable ?? null,
            })),
            profile.mealExempt,
          );
          const taxableMonthly = (
            BigInt(draft.gross) - BigInt(nonTaxable)
          ).toString();
          const profileQuote = quoteWithholding(data.payDate, {
            taxableMonthly,
            familyCount: profile.familyCount,
            eligibleChildren: profile.eligibleChildren,
            rate: profile.rate,
            regularResidentMain: true,
          });
          withholdingEvidence = {
            itemCode: fromProfile.itemCode,
            incomeTax: profileQuote.incomeTax,
            rate: profileQuote.rate,
            effectiveFrom: profileQuote.effectiveFrom,
            sourceSha256: profileQuote.sourceSha256,
            sourceUrl: profileQuote.sourceUrl,
            source: "profile",
            taxableMonthly,
            nonTaxableAmount: nonTaxable,
            taxProfileId: profile.id,
            taxProfileRowVersion: profile.rowVersion,
          };
        }
        const localIncomeTaxEvidence: LocalIncomeTaxEvidence | undefined =
          withholdingEvidence && localItemCode
            ? {
                itemCode: localItemCode,
                incomeTaxItemCode: withholdingEvidence.itemCode,
                incomeTax: withholdingEvidence.incomeTax,
                amount: localIncomeTax(withholdingEvidence.incomeTax),
                rule: localIncomeTaxRule,
                sourceUrl: localIncomeTaxSource,
              }
            : undefined;
        const inputsWithTax = [
          ...data.amounts,
          ...(withholdingEvidence && withholdingEvidence.incomeTax !== "0"
            ? [
                {
                  code: withholdingEvidence.itemCode,
                  amount: withholdingEvidence.incomeTax,
                  reason: fromProfile
                    ? profileTaxReason
                    : "국세청 근로소득 간이세액표",
                },
              ]
            : []),
          ...(localIncomeTaxEvidence && localIncomeTaxEvidence.amount !== "0"
            ? [
                {
                  code: localIncomeTaxEvidence.itemCode,
                  amount: localIncomeTaxEvidence.amount,
                  reason: localTaxReason,
                },
              ]
            : []),
        ];
        const calculated = calculateAmounts(
          salaryBasisEvidence.baseAmount,
          [...inputsWithTax, ...insuranceLines],
          items,
          benefits,
          baseReason,
        );
        // 계산 시점의 계정 매핑을 줄에 남겨 검토한 내용 그대로 전기한다.
        const amounts = {
          ...calculated,
          amounts: calculated.amounts.map((line) => ({
            ...line,
            accountCode:
              catalog.get(line.code)?.accountCode ??
              (line.code === localIncomeTaxEvidence?.itemCode
                ? payrollDefaultAccounts.localIncomeTax
                : line.kind === "earning"
                  ? payrollDefaultAccounts.earning
                  : payrollDefaultAccounts.deduction),
          })),
        };
        try {
          payrollJournalLines(amounts.amounts, amounts.net);
        } catch {
          throw invalid("급여 항목의 계정 매핑을 확인하세요.");
        }
        if (
          selected &&
          BigInt(selected.inputs.taxableMonthly) > BigInt(amounts.gross)
        )
          throw invalid("과세 월급은 해당 급여의 지급 합계 이하여야 합니다.");
        const snapshot: PayrollSnapshot = {
          employeeNo: person.employeeNo,
          employeeName: person.name,
          payDate: data.payDate,
          salaryBasisEvidence,
          statutoryVerification:
            data.statutoryVerification ||
            (taxItemCode ? "국세청 근로소득 간이세액표" : "사회보험 고지 반영"),
          ...(withholdingEvidence ? { withholdingEvidence } : {}),
          ...(localIncomeTaxEvidence ? { localIncomeTaxEvidence } : {}),
          ...(insuranceEvidence.length ? { insuranceEvidence } : {}),
          workRegimes: payrollRegimeBasis(closure.days),
          benefits,
          attendance: {
            version: closure.version,
            closedAt: closure.closedAt.toISOString(),
            plannedMinutes: monthly.planned,
            workedMinutes: monthly.worked,
            ...(monthly.nightWorkedMinutes !== undefined
              ? { nightWorkedMinutes: monthly.nightWorkedMinutes }
              : {}),
            ...(monthly.calendarWorkedMinutes !== undefined
              ? {
                  calendarWorkedMinutes: monthly.calendarWorkedMinutes,
                  calendarNightWorkedMinutes:
                    monthly.calendarNightWorkedMinutes,
                }
              : {}),
          },
          ...amounts,
        };
        if (run) {
          await tx
            .update(payrollRuns)
            .set({ snapshot, rowVersion: run.rowVersion + 1 })
            .where(key);
          return { id: run.id };
        }
        const [created] = await tx
          .insert(payrollRuns)
          .values({
            employeeId: person.id,
            orgId: person.orgId,
            month: data.month,
            snapshot,
          })
          .returning({ id: payrollRuns.id });
        return created;
      },
      data.action === "saveItem"
        ? ["payrollItem"]
        : data.action === "saveInsuranceNotice"
          ? ["insuranceBasis", "insuranceNotice"]
          : ["payrollStatus"],
    );
  });
}
