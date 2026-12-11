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
import { seoulDate } from "../../core/attendance";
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
  requireManager,
  payrollForbidden as forbidden,
  type PayrollActor as Actor,
} from "./access";
const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
const conflict = (message: string) =>
  new ApiError(409, "PAYROLL_CONFLICT", message);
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
  if (!person)
    throw new ApiError(
      404,
      "NOT_FOUND",
      "급여 처리 범위에 해당 사원이 없습니다.",
    );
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
      throw conflict("복리후생 급여 반영 내역을 확인하세요.");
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
  if (!org)
    throw new ApiError(404, "NOT_FOUND", "급여 처리 조직을 찾을 수 없습니다.");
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
  if (run?.finalizedAt) throw conflict("이미 확정한 급여입니다.");
  if (afterRetirementMonth(person.retiredOn, month))
    throw conflict("퇴직월 이후의 급여는 처리할 수 없습니다.");
  if ((run?.rowVersion ?? null) !== rowVersion)
    throw conflict("급여 결과가 변경되었습니다. 다시 조회하세요.");
  const [closure] = await tx
    .select()
    .from(dayWorkClosures)
    .where(forClosure(person, month))
    .for("share");
  if (!closure) throw conflict("해당 사원의 월 근태를 먼저 마감하세요.");
  return {
    run,
    closure,
    benefits: await benefitsForPayroll(tx, person, month),
    salaryBasis,
    insuranceNotices:
      (await currentInsuranceNotices(tx, person.orgId, [person.id], month)).get(
        person.id,
      ) ?? [],
  };
}

function validateFinalization(
  {
    run,
    closure,
    benefits,
    insuranceNotices,
    salaryBasis,
  }: Awaited<ReturnType<typeof lockPayrollInputs>>,
  person: Staff,
) {
  if (!run) throw conflict("급여를 계산하고 검토하세요.");
  const issue = draftIssue(
    run,
    person,
    closure,
    benefits,
    insuranceNotices,
    salaryBasis,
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
    throw new ApiError(404, "NOT_FOUND", "급여 처리 조직의 직원만 선택하세요.");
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
      return { mode, statement: statement(run) };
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
      suggestedPayDate: await readPayDateSuggestion(
        tx,
        person.orgId,
        month.data,
      ),
      attendanceClosed: Boolean(closure),
      afterRetirementMonth: afterRetirementMonth(person.retiredOn, month.data),
      statutoryVerification: run?.snapshot.statutoryVerification ?? null,
      withholdingEvidence: run?.snapshot.withholdingEvidence,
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
    const selected = data.action === "calculate" ? data.withholding : undefined;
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
      );
    const withholdingEvidence =
      quote && selected
        ? {
            itemCode: selected.itemCode,
            incomeTax: quote.incomeTax,
            rate: quote.rate,
            effectiveFrom: quote.effectiveFrom,
            sourceSha256: quote.sourceSha256,
            sourceUrl: quote.sourceUrl,
          }
        : undefined;
    const recorded =
      data.action === "calculate"
        ? { ...data, withholding: withholdingEvidence }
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
            );
          const values = {
            name: data.name,
            kind: data.kind,
            enabled: data.enabled,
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
            throw conflict("이미 등록된 급여 항목입니다. 다시 조회하세요.");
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
          data.month > seoulDate(new Date()).slice(0, 7) ||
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
        if (selected) usedCodes.add(selected.itemCode);
        const appliedNotices = new Set<string>();
        const insuranceEvidence: PayrollInsuranceEvidence[] = [];
        for (const { noticeId, itemCode } of selections) {
          const notice = insuranceNotices.find(
            (entry) => entry.id === noticeId,
          );
          if (!notice)
            throw conflict(
              "현재 사회보험 고지가 변경되었습니다. 다시 조회하고 계산하세요.",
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
          ((!selected && !insuranceEvidence.length) || manualStatutory) &&
          !data.statutoryVerification
        )
          throw invalid("수기 법정 공제 검증 근거를 입력하세요.");
        if (
          selected &&
          (!items.some(
            (item) =>
              item.code === selected.itemCode &&
              item.kind === "statutoryDeduction",
          ) ||
            data.amounts.some(({ code }) => code === selected.itemCode))
        )
          throw invalid(
            "사용 중인 소득세 항목을 지정하고 같은 항목의 수기 금액을 제거하세요.",
          );
        const inputsWithTax =
          withholdingEvidence && withholdingEvidence.incomeTax !== "0"
            ? [
                ...data.amounts,
                {
                  code: withholdingEvidence.itemCode,
                  amount: withholdingEvidence.incomeTax,
                  reason: "국세청 근로소득 간이세액표",
                },
              ]
            : data.amounts;
        const amounts = calculateAmounts(
          salaryBasisEvidence.baseAmount,
          [
            ...inputsWithTax,
            ...insuranceEvidence.flatMap(({ itemCode, notice }) =>
              notice.totalAmount !== "0"
                ? [
                    {
                      code: itemCode,
                      amount: notice.totalAmount,
                      reason: "사회보험 고지 반영",
                    },
                  ]
                : [],
            ),
          ],
          items,
          benefits,
          salaryBasisEvidence.method === "single"
            ? "적용일 기준 월 기본급"
            : "확인한 월중 기본급",
        );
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
            (selected ? "국세청 근로소득 간이세액표" : "사회보험 고지 반영"),
          ...(withholdingEvidence ? { withholdingEvidence } : {}),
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
