import { randomUUID } from "node:crypto";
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
  appUsers,
  auditEvents,
  employees,
  organizations,
} from "../../packages/server/db/schema";

const org = randomUUID();
const otherOrg = randomUUID();
const manager = randomUUID();
const employee = randomUUID();
const outsider = randomUUID();
const ids = [manager, employee, outsider];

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
    await tx.delete(payrollRuns).where(inArray(payrollRuns.employeeId, ids));
    await tx
      .delete(benefitCommands)
      .where(inArray(benefitCommands.actorId, ids));
    await tx
      .delete(benefitRequests)
      .where(inArray(benefitRequests.employeeId, ids));
    await tx.delete(benefitPolicies).where(eq(benefitPolicies.orgId, org));
    await tx.delete(appUsers).where(inArray(appUsers.id, ids));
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
