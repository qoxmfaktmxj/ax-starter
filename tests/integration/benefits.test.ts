import {
  deleteKnownSalaryProfiles,
  seedKnownSalaryProfiles,
} from "./payroll-fixtures";
import { createHash, randomUUID } from "node:crypto";
import { businessDate } from "../../packages/core/time-zone";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import {
  decideBenefit,
  readBenefits,
  saveBenefitPolicy,
  submitBenefit,
  withdrawBenefit,
} from "../../packages/server/benefits/service";
import {
  benefitCommands,
  benefitPolicies,
  benefitRequests,
} from "../../packages/server/benefits/tables";
import { db } from "../../packages/server/db";
import { payrollRuns } from "../../packages/server/payroll/tables";
import {
  readPayroll,
  writePayroll,
} from "../../packages/server/payroll/service";
import {
  financeJournals,
  financeLedgerEntries,
} from "../../packages/server/finance/tables";
import {
  appUsers,
  auditEvents,
  commandResults,
  dayWorkClosures,
  employees,
  organizations,
} from "../../packages/server/db/schema";

const org = randomUUID();
const otherOrg = randomUUID();
const manager = randomUUID();
const employee = randomUUID();
const outsider = randomUUID();
const alias = randomUUID();
const payrollAdmin = randomUUID();
const ids = [manager, employee, outsider];
const actors = [...ids, alias, payrollAdmin];

it("기존 1회 정책 생성 및 신청의 요청 번호는 주기 필드 없이 재전송된다", async () => {
  const admin = await resolveActorContext(manager);
  const staff = await resolveActorContext(employee);
  const create = {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: org,
    code: "OLD-ONCE",
    name: "기존 1회 정책",
    limitAmount: 100000,
    startsOn: "2000-01-01",
    endsOn: "2099-12-31",
    active: true,
    payrollKind: null,
  };
  const [stored] = await db
    .insert(benefitPolicies)
    .values({
      code: create.code,
      orgId: org,
      name: create.name,
      limitAmount: create.limitAmount,
      startsOn: create.startsOn,
      endsOn: create.endsOn,
      active: true,
    })
    .returning();
  const oldSignature = createHash("sha256")
    .update(JSON.stringify(["", create]))
    .digest("hex");
  await db.insert(benefitCommands).values({
    requestId: create.requestId,
    actorId: manager,
    action: "benefits.policy.save",
    signature: oldSignature,
    resultId: stored.id,
  });
  expect(await saveBenefitPolicy(admin, create)).toEqual({ id: stored.id });
  expect(stored.cycle).toBe("ONCE");
  const request = {
    requestId: randomUUID(),
    policyId: stored.id,
    policyVersion: 1,
    amount: 20000,
    description: "기존 신청",
  };
  const [requested] = await db
    .insert(benefitRequests)
    .values({
      employeeId: employee,
      orgId: org,
      policyId: stored.id,
      policyVersion: 1,
      benefitName: stored.name,
      limitAmount: stored.limitAmount,
      amount: request.amount,
      description: request.description,
      submittedAt: new Date(),
    })
    .returning();
  await db.insert(benefitCommands).values({
    requestId: request.requestId,
    actorId: employee,
    action: "benefits.request.submit",
    signature: createHash("sha256")
      .update(JSON.stringify([stored.id, request]))
      .digest("hex"),
    resultId: requested.id,
  });
  expect(await submitBenefit(staff, request)).toEqual({ id: requested.id });
  expect(requested.budgetPeriod).toBeNull();
  await expect(
    submitBenefit(staff, { ...request, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  await withdrawBenefit(staff, requested.id, {
    requestId: randomUUID(),
    rowVersion: 1,
  });
});

it("월별 지원의 별도 승인 두 건을 같은 귀속월 급여에 각각 한 번 확정한다", async () => {
  const admin = await resolveActorContext(manager);
  const staff = await resolveActorContext(employee);
  const payroll = await resolveActorContext(payrollAdmin);
  const month = (await readBenefits(staff)).today.slice(0, 7);
  const { id: policyId } = await saveBenefitPolicy(admin, {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: org,
    code: "PAY-BOTH",
    name: "가상 반복 지원",
    limitAmount: 100000,
    cycle: "MONTHLY",
    startsOn: "2020-01-01",
    endsOn: "2099-12-31",
    active: true,
    payrollKind: "earning",
  });
  const applications = [];
  for (const approvedAmount of [20000, 30000]) {
    const claim = await submitBenefit(staff, {
      requestId: randomUUID(),
      policyId,
      policyVersion: 1,
      amount: approvedAmount,
      description: "가상 신청",
    });
    const approve = {
      requestId: randomUUID(),
      rowVersion: 1,
      decision: "APPROVED",
      approvedAmount,
      payrollMonth: month,
    };
    expect(await decideBenefit(admin, claim.id, approve)).toEqual({
      id: claim.id,
    });
    expect(await decideBenefit(admin, claim.id, approve)).toEqual({
      id: claim.id,
    });
    applications.push({ id: claim.id, amount: String(approvedAmount) });
  }
  await db.insert(dayWorkClosures).values({
    orgId: org,
    employeeId: employee,
    month,
    version: "b".repeat(64),
    closedBy: payrollAdmin,
    days: [
      {
        date: month + "-01",
        plan: null,
        scheduled: true,
        planned: 480,
        workedMs: 480 * 60000,
        first: null,
        last: null,
        status: "complete",
        events: [],
      },
    ],
  });
  const employeeNo = employee.slice(0, 20);
  const command = {
    action: "calculate",
    requestId: randomUUID(),
    employeeNo,
    month,
    rowVersion: null,
    payDate: month + "-25",
    statutoryVerification: "가상 확인 근거",
    amounts: [],
  };
  await writePayroll(payroll, command);
  const finalize = {
    action: "finalize",
    reviewed: true,
    requestId: randomUUID(),
    employeeNo,
    month,
    rowVersion: 1,
  };
  const final = await writePayroll(payroll, finalize);
  expect(await writePayroll(payroll, finalize)).toEqual(final);
  const [run] = await db
    .select()
    .from(payrollRuns)
    .where(
      and(eq(payrollRuns.employeeId, employee), eq(payrollRuns.month, month)),
    );
  expect(run.finalizedAt).not.toBeNull();
  expect(run.snapshot.benefits).toHaveLength(2);
  expect(run.snapshot.benefits).toEqual(
    expect.arrayContaining(
      applications.map((row) => expect.objectContaining(row)),
    ),
  );
  expect(run.snapshot).toMatchObject({
    gross: "2050000",
    deductions: "0",
    net: "2050000",
  });
  const view = await readPayroll(
    payroll,
    new URLSearchParams({ mode: "manage", employeeNo, month }),
  );
  if (view.mode !== "manage") throw Error("급여 관리 조회 실패");
  expect(view.benefits).toEqual(run.snapshot.benefits);
});

it.each(["MONTHLY", "ANNUAL"] as const)(
  "%s 복리후생은 대기 금액과 실제 승인액을 합산하고 이전 기간을 분리한다",
  async (cycle) => {
    const admin = await resolveActorContext(manager),
      staff = await resolveActorContext(employee),
      linkedAccount = await resolveActorContext(alias);
    const create = {
      id: null,
      rowVersion: null,
      requestId: randomUUID(),
      orgId: org,
      code: "BUDGET-" + cycle,
      name: "가상 반복 지원",
      cycle,
      limitAmount: 100000,
      startsOn: "2000-01-01",
      endsOn: "2099-12-31",
      active: true,
    };
    const { id: policyId } = await saveBenefitPolicy(admin, create);
    const req = (amount: number) => ({
      policyId,
      policyVersion: 1,
      requestId: randomUUID(),
      amount,
      description: "가상 지원 영수증",
    });
    const balance = async () =>
      (await readBenefits(staff)).policies.find((p) => p.id === policyId)!;
    const first = req(60000);
    const a = await submitBenefit(staff, first);
    expect(await submitBenefit(staff, first)).toEqual(a);
    expect(await balance()).toMatchObject({
      pendingAmount: 60000,
      approvedTotal: 0,
      availableAmount: 40000,
    });
    await expect(
      saveBenefitPolicy(admin, {
        ...create,
        id: policyId,
        rowVersion: 1,
        limitAmount: 50000,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 409 });
    await decideBenefit(admin, a.id, {
      requestId: randomUUID(),
      rowVersion: 1,
      decision: "APPROVED",
      approvedAmount: 40000,
    });
    expect(await balance()).toMatchObject({
      pendingAmount: 0,
      approvedTotal: 40000,
      availableAmount: 60000,
    });
    await expect(
      saveBenefitPolicy(admin, {
        ...create,
        id: policyId,
        rowVersion: 1,
        limitAmount: 39000,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 409 });
    const concurrent = await Promise.allSettled([
      submitBenefit(linkedAccount, req(60000)),
      submitBenefit(staff, req(60000)),
    ]);
    expect(concurrent.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(concurrent.find((r) => r.status === "rejected")).toMatchObject({
      reason: { status: 409 },
    });
    const pending = concurrent.find((r) => r.status === "fulfilled")!;
    expect(await balance()).toMatchObject({ availableAmount: 0 });
    await withdrawBenefit(staff, pending.value.id, {
      requestId: randomUUID(),
      rowVersion: 1,
    });
    expect(await balance()).toMatchObject({ availableAmount: 60000 });
    const today = (await readBenefits(staff)).today;
    const period = today.slice(0, cycle === "MONTHLY" ? 7 : 4);
    expect(
      (await readBenefits(staff)).history.find((r) => r.id === a.id)
        ?.budgetPeriod,
    ).toBe(period);
    const starts = cycle === "MONTHLY" ? period + "-01" : period + "-01-01";
    const prior = new Date(new Date(starts + "T00:00:00+09:00").getTime() - 1);
    await db
      .update(benefitRequests)
      .set({
        budgetPeriod: businessDate(prior).slice(0, cycle === "MONTHLY" ? 7 : 4),
        submittedAt: prior,
      })
      .where(eq(benefitRequests.id, a.id));
    expect(await balance()).toMatchObject({
      approvedTotal: 0,
      availableAmount: 100000,
    });
    await expect(
      saveBenefitPolicy(admin, {
        ...create,
        id: policyId,
        rowVersion: 1,
        requestId: randomUUID(),
        cycle: "ONCE",
      }),
    ).rejects.toMatchObject({ status: 422 });
  },
);

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [org, otherOrg].map((id) => ({
        id,
        code: id.slice(0, 20),
        name: "복리후생 검사 조직",
      })),
    );
    for (const id of ids) {
      const orgId = id === outsider ? otherOrg : org;
      await tx.insert(employees).values({
        id,
        orgId,
        employeeNo: id.slice(0, 20),
        name: "복리후생 검사 사원",
        hireDate: "2020-01-01",
        monthlySalary: "2000000.00",
      });
      await tx.insert(appUsers).values({
        id,
        orgId,
        employeeId: id,
        issuer: "benefits-test",
        subject: id,
        roleCode: id === manager ? "ORG_MANAGER" : "PURCHASE_REQUESTER",
        dataScope: id === manager ? "ORG" : "SELF",
      });
    }
    await tx.insert(appUsers).values([
      {
        id: alias,
        orgId: org,
        employeeId: employee,
        issuer: "benefits-test",
        subject: alias,
        roleCode: "PURCHASE_REQUESTER",
        dataScope: "SELF",
      },
      {
        id: payrollAdmin,
        orgId: org,
        employeeId: manager,
        issuer: "benefits-test",
        subject: payrollAdmin,
        roleCode: "HR_ADMIN",
        dataScope: "ALL",
      },
    ]);
    await seedKnownSalaryProfiles(tx, ids);
  });
});

it("급여 반영 유형은 신청 시점으로 고정하고 확정된 월의 신규 반영을 막는다", async () => {
  const reviewer = await resolveActorContext(manager);
  const applicant = await resolveActorContext(employee);
  const create = {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: org,
    code: "PAY-TEST",
    name: "합성 급여 반영",
    limitAmount: 50_000,
    startsOn: "2020-01-01",
    endsOn: "2100-12-31",
    active: true,
    payrollKind: "earning",
  };
  const { id: policyId } = await saveBenefitPolicy(reviewer, create);
  const { id } = await submitBenefit(applicant, {
    requestId: randomUUID(),
    policyId,
    policyVersion: 1,
    amount: 45_000,
    description: "합성 신청 사유",
  });
  await saveBenefitPolicy(reviewer, {
    ...create,
    id: policyId,
    rowVersion: 1,
    requestId: randomUUID(),
    payrollKind: "companyDeduction",
  });
  await db.insert(payrollRuns).values({
    employeeId: employee,
    orgId: org,
    month: "2099-12",
    finalizedAt: new Date(),
    snapshot: {
      employeeNo: "SYNTH",
      employeeName: "복리후생 검사 사원",
      payDate: "2099-12-25",
      statutoryVerification: "합성 검사",
      benefits: [],
      amounts: [],
      attendance: {
        version: "1",
        closedAt: "2099-12-25T00:00:00Z",
        plannedMinutes: 0,
        workedMinutes: 0,
      },
      gross: "0",
      deductions: "0",
      net: "0",
    },
  });
  const approval = {
    requestId: randomUUID(),
    rowVersion: 1,
    decision: "APPROVED",
    approvedAmount: 40_000,
  };
  await expect(decideBenefit(reviewer, id, approval)).rejects.toMatchObject({
    status: 422,
  });
  await expect(
    decideBenefit(reviewer, id, { ...approval, payrollMonth: "2099-12" }),
  ).rejects.toMatchObject({ status: 409 });
  await decideBenefit(reviewer, id, { ...approval, payrollMonth: "2100-01" });
  await expect(
    withdrawBenefit(applicant, id, { requestId: randomUUID(), rowVersion: 2 }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (await readBenefits(applicant)).history.find((row) => row.id === id),
  ).toMatchObject({
    status: "APPROVED",
    payrollKind: "earning",
    payrollMonth: "2100-01",
    approvedAmount: 40000,
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    const journalIds = tx
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(inArray(payrollRuns.employeeId, ids));
    await tx
      .delete(financeLedgerEntries)
      .where(inArray(financeLedgerEntries.journalId, journalIds));
    await tx
      .delete(financeJournals)
      .where(inArray(financeJournals.id, journalIds));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actors));
    await tx.delete(payrollRuns).where(inArray(payrollRuns.employeeId, ids));
    await tx
      .delete(dayWorkClosures)
      .where(inArray(dayWorkClosures.employeeId, ids));
    await tx
      .delete(benefitCommands)
      .where(inArray(benefitCommands.actorId, actors));
    await tx
      .delete(benefitRequests)
      .where(inArray(benefitRequests.employeeId, ids));
    await tx.delete(benefitPolicies).where(eq(benefitPolicies.orgId, org));
    await tx.delete(appUsers).where(inArray(appUsers.id, actors));
    await deleteKnownSalaryProfiles(tx, ids);
    await tx.delete(employees).where(inArray(employees.id, ids));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [org, otherOrg]));
  });
});

it("신청 당시 기준을 보존하며 조직 범위, 동시 중복, 승인과 감사의 원자성을 검사한다", async () => {
  const reviewer = await resolveActorContext(manager);
  const applicant = await resolveActorContext(employee);
  const foreign = await resolveActorContext(outsider);
  const policy = {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: org,
    code: "WELL",
    name: "건강 지원",
    limitAmount: 100_000,
    startsOn: "2020-01-01",
    endsOn: "2099-12-31",
    active: true,
  };
  await expect(
    saveBenefitPolicy(reviewer, { ...policy, orgId: otherOrg }),
  ).rejects.toMatchObject({ status: 403 });
  await expect(saveBenefitPolicy(applicant, policy)).rejects.toMatchObject({
    status: 403,
  });
  const { id: policyId } = await saveBenefitPolicy(reviewer, policy);
  expect(await saveBenefitPolicy(reviewer, policy)).toEqual({ id: policyId });
  await expect(
    saveBenefitPolicy(reviewer, { ...policy, limitAmount: 120_000 }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await readBenefits(foreign)).policies).toEqual([]);
  expect((await readBenefits(applicant)).policies).toContainEqual(
    expect.objectContaining({ id: policyId, rowVersion: 1 }),
  );
  const application = {
    requestId: randomUUID(),
    policyId,
    policyVersion: 1,
    amount: 90_000,
    description: "합성 신청 사유",
  };
  await expect(submitBenefit(foreign, application)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    submitBenefit(applicant, { ...application, amount: 100_001 }),
  ).rejects.toMatchObject({ status: 422 });
  const results = await Promise.allSettled([
    submitBenefit(applicant, application),
    submitBenefit(applicant, { ...application, requestId: randomUUID() }),
  ]);
  const winners = results.filter((result) => result.status === "fulfilled");
  expect(winners).toHaveLength(1);
  expect(results.find((result) => result.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  const { id } = winners[0].value;
  const stored = (await readBenefits(applicant)).history[0];
  expect(stored).toMatchObject({
    id,
    limitAmount: 100_000,
    amount: 90_000,
    rowVersion: 1,
  });
  expect((await readBenefits(foreign)).history).toEqual([]);
  expect((await readBenefits(reviewer)).inbox).toEqual([stored]);
  const update = {
    ...policy,
    requestId: randomUUID(),
    id: policyId,
    rowVersion: 1,
    limitAmount: 50_000,
  };
  await saveBenefitPolicy(reviewer, update);
  await expect(
    saveBenefitPolicy(reviewer, { ...update, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const approval = {
    requestId: randomUUID(),
    rowVersion: 1,
    decision: "APPROVED",
    approvedAmount: 80_000,
  };
  await expect(decideBenefit(applicant, id, approval)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    decideBenefit(reviewer, id, { ...approval, approvedAmount: 90_001 }),
  ).rejects.toMatchObject({ status: 422 });
  const processed = await Promise.allSettled([
    decideBenefit(reviewer, id, approval),
    decideBenefit(reviewer, id, {
      requestId: randomUUID(),
      rowVersion: 1,
      decision: "REJECTED",
      reason: "합성 사유",
    }),
  ]);
  expect(
    processed.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  const result = (await readBenefits(applicant)).history[0];
  expect(result).toMatchObject({ id, limitAmount: 100_000, rowVersion: 2 });
  expect(result.status).toBe(
    processed[0].status === "fulfilled" ? "APPROVED" : "REJECTED",
  );
  if (processed[0].status === "fulfilled") {
    expect(result.approvedAmount).toBe(80_000);
    expect(await decideBenefit(reviewer, id, approval)).toEqual({ id });
  }
  expect((await readBenefits(reviewer)).inbox).toEqual([]);
  const audit = await db
    .select()
    .from(auditEvents)
    .where(
      inArray(auditEvents.correlationId, [
        reviewer.correlationId,
        applicant.correlationId,
      ]),
    );
  expect(audit.map((event) => event.action).sort()).toEqual([
    "benefits.policy.save",
    "benefits.policy.save",
    "benefits.request.decide",
    "benefits.request.submit",
  ]);
});

it("본인 접수 건만 회수하고 과거 신청과 급여 기준을 보존한 채 재신청한다", async () => {
  const reviewer = await resolveActorContext(manager);
  const applicant = await resolveActorContext(employee);
  const foreign = await resolveActorContext(outsider);
  const policy = {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    orgId: org,
    code: "WITHDRAW",
    name: "회수 검사 지원",
    limitAmount: 100_000,
    startsOn: "2020-01-01",
    endsOn: "2099-12-31",
    active: true,
    payrollKind: "earning",
  };
  const { id: policyId } = await saveBenefitPolicy(reviewer, policy);
  const initial = {
    requestId: randomUUID(),
    policyId,
    policyVersion: 1,
    amount: 90_000,
    description: "처음 신청 사유",
  };
  const { id } = await submitBenefit(applicant, initial);
  const original = (await readBenefits(applicant)).history.find(
    (row) => row.id === id,
  );
  const withdrawal = { requestId: randomUUID(), rowVersion: 1 };
  await expect(withdrawBenefit(reviewer, id, withdrawal)).rejects.toMatchObject(
    { status: 404 },
  );
  await expect(withdrawBenefit(foreign, id, withdrawal)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    withdrawBenefit(applicant, id, { ...withdrawal, rowVersion: 2 }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (await readBenefits(applicant)).policies.some((row) => row.id === policyId),
  ).toBe(false);
  const results = await Promise.all([
    withdrawBenefit(applicant, id, withdrawal),
    withdrawBenefit(applicant, id, withdrawal),
  ]);
  expect(results).toEqual([{ id }, { id }]);
  await expect(
    withdrawBenefit(applicant, id, { requestId: randomUUID(), rowVersion: 2 }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    decideBenefit(reviewer, id, {
      requestId: randomUUID(),
      rowVersion: 1,
      decision: "APPROVED",
      approvedAmount: 80_000,
      payrollMonth: "2099-10",
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect(
    (await readBenefits(reviewer)).inbox.some((row) => row.id === id),
  ).toBe(false);
  const after = await readBenefits(applicant);
  expect(after.policies).toContainEqual(
    expect.objectContaining({ id: policyId }),
  );
  expect(after.history.find((row) => row.id === id)).toEqual({
    ...original,
    status: "WITHDRAWN",
    rowVersion: 2,
    withdrawnAt: expect.any(String),
  });
  const later = await submitBenefit(applicant, {
    ...initial,
    requestId: randomUUID(),
    description: "다시 신청",
  });
  expect(later.id).not.toBe(id);
  const competing = await Promise.allSettled([
    withdrawBenefit(applicant, later.id, {
      requestId: randomUUID(),
      rowVersion: 1,
    }),
    decideBenefit(reviewer, later.id, {
      requestId: randomUUID(),
      rowVersion: 1,
      decision: "APPROVED",
      approvedAmount: 80_000,
      payrollMonth: "2099-10",
    }),
  ]);
  expect(
    competing.filter((value) => value.status === "fulfilled"),
  ).toHaveLength(1);
  expect(competing.find((value) => value.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  const event = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.action, "benefits.request.withdraw"),
        eq(auditEvents.correlationId, applicant.correlationId),
      ),
    );
  expect(event.filter((item) => item.subjectIds?.includes(id))).toHaveLength(1);
});
