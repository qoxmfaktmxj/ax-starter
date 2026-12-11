import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { PayrollSnapshot } from "../../packages/contracts/payroll";
import type { SeveranceDraftEvidence } from "../../packages/contracts/severance-workspace";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import { payrollRuns } from "../../packages/server/payroll/tables";
import {
  changeSeverance,
  readSeverance,
} from "../../packages/server/retirement/severance";
import { severanceCases } from "../../packages/server/retirement/severance-tables";
import { retirementCases } from "../../packages/server/retirement/tables";

const hrId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const alternate = randomUUID();
const manager = randomUUID();
const subject = randomUUID();
const foreign = randomUUID();
const active = randomUUID();
const org = randomUUID();
const foreignOrg = randomUUID();
const retirement = randomUUID();
const unfinished = randomUUID();
const july = randomUUID();
const august = randomUUID();
const october = randomUUID();
const externalPayroll = randomUUID();
const openPayroll = randomUUID();
const last = "2025-10-15";
const people = [subject, foreign, manager, active];
const accounts = [alternate, manager, subject];

function payroll(gross: string, month: string): PayrollSnapshot {
  return {
    employeeNo: "TEST",
    employeeName: "합성 급여",
    gross,
    net: gross,
    deductions: "0",
    payDate: month + "-25",
    statutoryVerification: "합성 증빙",
    benefits: [],
    attendance: {
      version: "a".repeat(64),
      closedAt: "2025-12-01T12:00:00Z",
      plannedMinutes: 1,
      workedMinutes: 1,
    },
    amounts: [
      {
        code: "BASE",
        name: "급여 원천 비공개 항목",
        kind: "earning",
        amount: gross,
        reason: "계좌 검증 내부 값",
      },
    ],
  };
}

beforeAll(async () => {
  const prefix = randomUUID().slice(0, 8);
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values([
      { id: org, code: prefix + "A", name: "합성 퇴직금 조직" },
      { id: foreignOrg, code: prefix + "B", name: "합성 별도 조직" },
    ]);
    for (const [index, id] of people.entries()) {
      await tx.insert(employees).values({
        id,
        orgId: id === foreign ? foreignOrg : org,
        employeeNo: prefix + index,
        name: "합성 사원",
        hireDate: "2020-01-01",
        status: id === subject ? "RETIRED" : "ACTIVE",
        retiredOn: id === subject ? last : null,
      });
    }
    await tx.insert(appUsers).values([
      {
        id: alternate,
        issuer: "severance-test",
        subject: alternate,
        roleCode: "HR_ADMIN",
        dataScope: "ALL",
      },
      {
        id: manager,
        issuer: "severance-test",
        subject: manager,
        roleCode: "ORG_MANAGER",
        dataScope: "ORG",
        orgId: org,
        employeeId: manager,
      },
      {
        id: subject,
        issuer: "severance-test",
        subject,
        roleCode: "PURCHASE_REQUESTER",
        dataScope: "SELF",
        orgId: org,
        employeeId: subject,
      },
    ]);
    await tx.insert(retirementCases).values([
      {
        id: retirement,
        employeeId: subject,
        employeeNo: prefix + "0",
        employeeName: "합성 사원",
        orgName: "합성 퇴직금 조직",
        date: last,
        status: "CONFIRMED",
        reason: "합성 퇴직",
        items: [],
        createdBy: hrId,
        confirmedBy: hrId,
        confirmedAt: new Date("2025-10-15T12:00:00Z"),
      },
      {
        id: unfinished,
        employeeId: active,
        employeeNo: prefix + "3",
        employeeName: "미확정 합성 사원",
        orgName: "합성 퇴직금 조직",
        date: last,
        status: "DRAFT",
        reason: "합성 퇴직",
        items: [],
        createdBy: hrId,
      },
    ]);
    await tx.insert(payrollRuns).values(
      [
        { id: july, month: "2025-07", employeeId: subject, orgId: org },
        { id: august, month: "2025-08", employeeId: subject, orgId: org },
        { id: october, month: "2025-10", employeeId: subject, orgId: org },
        {
          id: externalPayroll,
          month: "2025-09",
          employeeId: foreign,
          orgId: foreignOrg,
        },
        { id: openPayroll, month: "2025-09", employeeId: subject, orgId: org },
      ].map((row) => ({
        ...row,
        snapshot: payroll("3000000", row.month),
        finalizedAt:
          row.id === openPayroll ? null : new Date("2025-12-01T12:00:00Z"),
      })),
    );
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(severanceCases)
      .where(inArray(severanceCases.employeeId, people));
    await tx
      .delete(retirementCases)
      .where(inArray(retirementCases.employeeId, people));
    await tx.delete(payrollRuns).where(inArray(payrollRuns.employeeId, people));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, accounts));
    await tx.delete(appUsers).where(inArray(appUsers.id, accounts));
    await tx.delete(employees).where(inArray(employees.id, people));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [org, foreignOrg]));
  });
});

const evidence: SeveranceDraftEvidence = {
  plan: "STATUTORY",
  continuityConfirmed: true,
  serviceEvidenceRef: "합성 근로계약 및 중간정산 확인",
  scheduledMinutes4Weeks: 9600,
  stableWorkingHours: true,
  wagePeriods: [
    {
      source: "PAYROLL",
      payrollRunId: july,
      from: "2025-07-16",
      to: "2025-07-31",
      amount: "1500000",
      evidenceRef: "합성 7월 귀속 안분 1",
    },
    {
      source: "PAYROLL",
      payrollRunId: august,
      from: "2025-08-01",
      to: "2025-08-31",
      amount: "3000000",
      evidenceRef: "합성 8월 확정급여 원천 2",
      unpaidWage: {
        amount: "140000",
        evidenceRef: "합성 8월 미지급 임금근거 3",
      },
    },
    {
      source: "DIRECT",
      from: "2025-09-01",
      to: "2025-09-30",
      amount: "3000000",
      evidenceRef: "합성 9월 미지급 확인",
    },
    {
      source: "PAYROLL",
      payrollRunId: october,
      from: "2025-10-01",
      to: last,
      amount: "1500000",
      evidenceRef: "합성 10월 귀속 안분 4",
    },
  ],
  excludedPeriods: [
    {
      from: "2025-09-10",
      to: "2025-09-12",
      amount: "300000",
      reason: "WORK_INJURY",
      evidenceRef: "합성 산재 기간 확인",
    },
  ],
  bonus: { amount: "1200000", evidenceRef: "합성 연간 상여 지급 원장" },
  annualLeaveAllowance: {
    amount: "120000",
    evidenceRef: "합성 연차수당 기존 확정 원장",
  },
  ordinaryDailyWage: { amount: "90000.25", evidenceRef: "합성 통상임금 확인" },
};

it("확정된 원천만 읽고, 대사한 초안을 한 번만 확정하며 개인 급여 원본은 노출하지 않는다", async () => {
  const hr = await resolveActorContext(hrId);
  const secondHr = await resolveActorContext(alternate);
  const orgManager = await resolveActorContext(manager);
  const employee = await resolveActorContext(subject);
  const withoutSalary = { ...hr, fieldGrants: {} };
  const salaryReadOnly = {
    ...hr,
    fieldGrants: {
      ...hr.fieldGrants,
      salary: { read: true, write: false, export: false },
    },
  };
  await expect(readSeverance(orgManager, retirement)).rejects.toMatchObject({
    status: 403,
  });
  await expect(readSeverance(employee, retirement)).rejects.toMatchObject({
    status: 403,
  });
  await expect(readSeverance(withoutSalary, retirement)).rejects.toMatchObject({
    status: 403,
  });
  await expect(
    readSeverance(salaryReadOnly, retirement),
  ).resolves.toMatchObject({ detail: { caseId: retirement } });
  await expect(readSeverance(hr, unfinished)).rejects.toMatchObject({
    status: 404,
  });
  const view = await readSeverance(hr, retirement);
  expect(view.cases.map((row) => row.id)).toContain(retirement);
  expect(view.cases.map((row) => row.id)).not.toContain(unfinished);
  expect(view.detail?.window).toMatchObject({
    periodStart: "2025-07-16",
    periodEnd: last,
  });
  expect(view.detail?.payroll.map((row) => row.id)).toEqual([
    july,
    august,
    october,
  ]);
  expect(JSON.stringify(view)).not.toContain("계좌 검증 내부 값");

  const start = {
    action: "calculate",
    requestId: randomUUID(),
    caseId: retirement,
    rowVersion: null,
    evidence,
  };
  await expect(changeSeverance(orgManager, start)).rejects.toMatchObject({
    status: 403,
  });
  await expect(changeSeverance(withoutSalary, start)).rejects.toMatchObject({
    status: 403,
  });
  await expect(changeSeverance(salaryReadOnly, start)).rejects.toMatchObject({
    status: 403,
  });
  const rows = evidence.wagePeriods;
  for (const payrollRunId of [externalPayroll, openPayroll]) {
    await expect(
      changeSeverance(hr, {
        ...start,
        evidence: {
          ...evidence,
          wagePeriods: [
            ...rows.slice(0, 2),
            { ...rows[2], source: "PAYROLL", payrollRunId },
            rows[3],
          ],
        },
      }),
    ).rejects.toMatchObject({ status: 422 });
  }
  await expect(
    changeSeverance(hr, {
      ...start,
      evidence: {
        ...evidence,
        wagePeriods: [{ ...rows[0], amount: "3000001" }, ...rows.slice(1)],
      },
    }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    changeSeverance(hr, {
      ...start,
      evidence: {
        ...evidence,
        wagePeriods: [
          rows[0],
          { ...rows[0], evidenceRef: "같은 급여 원천 두 번째 사용" },
          ...rows.slice(1),
        ],
      },
    }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    changeSeverance(hr, {
      ...start,
      evidence: {
        ...evidence,
        bonus: { amount: "600000", evidenceRef: rows[2].evidenceRef },
      },
    }),
  ).rejects.toMatchObject({ status: 422 });
  const incomplete = await changeSeverance(hr, {
    ...start,
    evidence: { ...evidence, wagePeriods: rows.slice(1) },
  });
  expect(
    (await readSeverance(hr, retirement)).detail?.draft?.result.status,
  ).toBe("REVIEW_REQUIRED");
  await expect(
    changeSeverance(hr, {
      action: "finalize",
      requestId: randomUUID(),
      caseId: retirement,
      rowVersion: incomplete.rowVersion,
      reviewed: true,
    }),
  ).rejects.toMatchObject({ status: 422 });
  const calculation = {
    ...start,
    requestId: randomUUID(),
    rowVersion: incomplete.rowVersion,
  };
  const draft = await changeSeverance(hr, calculation);
  expect(await changeSeverance(hr, calculation)).toEqual(draft);
  const ready = (await readSeverance(hr, retirement)).detail!.draft!;
  expect(ready.result).toMatchObject({
    status: "CALCULATED",
    periodStart: "2025-07-16",
    periodEnd: last,
    excludedDays: 3,
    ordinaryPeriodWages: "9140000",
    excludedWages: "300000",
    bonusIncluded: "300000.00",
    annualLeaveAllowanceIncluded: "30000.00",
    grossWon: "17910929",
  });
  expect(ready.evidence).toEqual(evidence);
  const finalize = {
    action: "finalize",
    requestId: randomUUID(),
    caseId: retirement,
    rowVersion: draft.rowVersion,
    reviewed: true,
  };
  await expect(changeSeverance(salaryReadOnly, finalize)).rejects.toMatchObject(
    { status: 403 },
  );
  await db
    .update(payrollRuns)
    .set({ rowVersion: 2 })
    .where(eq(payrollRuns.id, august));
  await expect(changeSeverance(hr, finalize)).rejects.toMatchObject({
    status: 409,
  });
  await expect(
    changeSeverance(hr, { ...start, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const updated = await changeSeverance(hr, {
    ...start,
    requestId: randomUUID(),
    rowVersion: draft.rowVersion,
  });
  const main = { ...finalize, rowVersion: updated.rowVersion };
  const other = { ...main, requestId: randomUUID() };
  const outcomes = await Promise.allSettled([
    changeSeverance(hr, main),
    changeSeverance(secondHr, other),
  ]);
  const wins = outcomes.filter((result) => result.status === "fulfilled");
  expect(wins).toHaveLength(1);
  expect(outcomes.find((result) => result.status === "rejected")).toMatchObject(
    { reason: { status: 409 } },
  );
  expect(
    await (outcomes[0].status === "fulfilled"
      ? changeSeverance(hr, main)
      : changeSeverance(secondHr, other)),
  ).toEqual(wins[0].value);
  const final = (await readSeverance(hr, retirement)).detail!;
  expect(final.draft?.evidence).not.toHaveProperty("serviceExclusions");
  expect(final.draft).toMatchObject({
    rowVersion: updated.rowVersion + 1,
    finalizedAt: expect.any(String),
    result: ready.result,
  });
  await db
    .update(employees)
    .set({ hireDate: "2021-01-01" })
    .where(eq(employees.id, subject));
  await db
    .update(payrollRuns)
    .set({ snapshot: payroll("999", "2025-08") })
    .where(eq(payrollRuns.id, august));
  expect((await readSeverance(hr, retirement)).detail).toEqual(final);
  const [storedFinal] = await db
    .select()
    .from(severanceCases)
    .where(eq(severanceCases.caseId, retirement));
  const legacyResult = {
    ...storedFinal.snapshot.result,
    ruleVersion: "KR-STATUTORY-SEVERANCE-2026-12-v1",
  };
  delete legacyResult.totalServiceDays;
  delete legacyResult.serviceExcludedDays;
  await db
    .update(severanceCases)
    .set({ snapshot: { ...storedFinal.snapshot, result: legacyResult } })
    .where(eq(severanceCases.id, storedFinal.id));
  const legacy = (await readSeverance(hr, retirement)).detail!.draft!;
  expect(legacy).toEqual({ ...final.draft, result: legacyResult });
  expect(legacy.result).not.toHaveProperty("serviceExcludedDays");
  await expect(
    changeSeverance(hr, {
      ...start,
      requestId: randomUUID(),
      rowVersion: final.draft!.rowVersion,
    }),
  ).rejects.toMatchObject({ status: 409 });
  const audit = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.action, "severance.finalize"),
        eq(auditEvents.outcome, "SUCCESS"),
        inArray(auditEvents.correlationId, [
          hr.correlationId,
          secondHr.correlationId,
        ]),
      ),
    );
  expect(audit).toHaveLength(1);
});

it("근로기간 제외 근거를 평균임금 제외와 별도로 검토, 재산정하고 확정본에 보존한다", async () => {
  const hr = await resolveActorContext(hrId);
  const caseId = randomUUID();
  await db
    .update(employees)
    .set({ status: "RETIRED", retiredOn: last })
    .where(eq(employees.id, foreign));
  const [person] = await db
    .select({ employeeNo: employees.employeeNo })
    .from(employees)
    .where(eq(employees.id, foreign));
  await db.insert(retirementCases).values({
    id: caseId,
    employeeId: foreign,
    employeeNo: person.employeeNo,
    employeeName: "합성 제외기간 검사",
    orgName: "합성 별도 조직",
    date: last,
    status: "CONFIRMED",
    reason: "합성 퇴직",
    items: [],
    createdBy: hrId,
    confirmedBy: hrId,
    confirmedAt: new Date("2025-10-15T12:00:00Z"),
  });
  const ordinary: SeveranceDraftEvidence = {
    ...evidence,
    wagePeriods: evidence.wagePeriods.map(
      ({ from, to, amount, evidenceRef }) => ({
        source: "DIRECT",
        from,
        to,
        amount,
        evidenceRef,
      }),
    ),
  };
  const calculate = {
    action: "calculate",
    caseId,
    requestId: randomUUID(),
    rowVersion: null,
    evidence: ordinary,
  };
  const baseline = await changeSeverance(hr, calculate);
  const original = (await readSeverance(hr, caseId)).detail!.draft!.result;
  expect(original.status).toBe("CALCULATED");
  const serviceExclusions = [
    {
      from: "2021-03-01",
      to: "2021-03-10",
      evidenceRef: "합성 개인휴직 승인 및 취업규칙 원천",
      reason: "AGREED_PERSONAL_LEAVE",
      basis: "WORK_RULES",
      protectedPeriodExcluded: false,
    },
  ] satisfies NonNullable<SeveranceDraftEvidence["serviceExclusions"]>;
  const revised = await changeSeverance(hr, {
    ...calculate,
    requestId: randomUUID(),
    rowVersion: baseline.rowVersion,
    evidence: { ...ordinary, serviceExclusions },
  });
  const current = (await readSeverance(hr, caseId)).detail!.draft!;
  expect(current.evidence.serviceExclusions).toEqual(serviceExclusions);
  expect(current.result).toMatchObject({
    status: "CALCULATED",
    serviceDays: original.serviceDays! - 10,
    serviceExcludedDays: 10,
    excludedDays: original.excludedDays,
    excludedWages: original.excludedWages,
    averageDailyWage: original.averageDailyWage,
  });
  const close = {
    action: "finalize",
    caseId,
    requestId: randomUUID(),
    rowVersion: revised.rowVersion,
    reviewed: true,
  };
  const [row] = await db
    .select()
    .from(severanceCases)
    .where(eq(severanceCases.caseId, caseId));
  const confirmedReference = [
    { ...serviceExclusions[0], evidenceRef: "합성 근거 번호 교체" },
  ];
  await db
    .update(severanceCases)
    .set({
      snapshot: {
        ...row.snapshot,
        evidence: { ...ordinary, serviceExclusions: confirmedReference },
      },
    })
    .where(eq(severanceCases.id, row.id));
  await expect(changeSeverance(hr, close)).rejects.toMatchObject({
    status: 409,
  });

  const recalculated = await changeSeverance(hr, {
    ...calculate,
    requestId: randomUUID(),
    rowVersion: revised.rowVersion,
    evidence: { ...ordinary, serviceExclusions: confirmedReference },
  });
  await changeSeverance(hr, { ...close, rowVersion: recalculated.rowVersion });
  const finalized = (await readSeverance(hr, caseId)).detail!.draft!;
  expect(finalized).toMatchObject({
    finalizedAt: expect.any(String),
    result: current.result,
    evidence: { serviceExclusions: confirmedReference },
  });
});

it("오래된 확정 퇴직건을 검색하고 다른 페이지에서도 선택한 상세를 유지한다", async () => {
  const hr = await resolveActorContext(hrId);
  const managerContext = await resolveActorContext(manager);
  const prefix = "PG-" + randomUUID().slice(0, 8).toUpperCase();
  const all = Array.from({ length: 105 }, (_, index) => ({
    id: randomUUID(),
    caseId: randomUUID(),
    employeeNo: prefix + "-" + index,
    employeeName: index === 0 ? "합성 목록 %_ 찾기" : "합성 목록 검사",
    retiredOn: index === 0 ? "2024-10-15" : last,
  }));
  people.push(...all.map(({ id }) => id));
  await db.transaction(async (tx) => {
    await tx.insert(employees).values(
      all.map(({ id, employeeNo, employeeName, retiredOn }) => ({
        id,
        employeeNo,
        name: employeeName,
        orgId: org,
        hireDate: "2020-01-01",
        status: "RETIRED",
        retiredOn,
      })),
    );
    await tx.insert(retirementCases).values(
      all.map(({ id, caseId, employeeNo, employeeName, retiredOn }) => ({
        id: caseId,
        employeeId: id,
        employeeNo,
        employeeName,
        orgName: "합성 퇴직금 조직",
        date: retiredOn,
        reason: "합성 페이지 검증",
        status: "CONFIRMED" as const,
        items: [],
        createdBy: hrId,
        confirmedBy: hrId,
        confirmedAt: new Date("2025-12-01T00:00:00Z"),
      })),
    );
  });
  const old = all[0];
  const first = await readSeverance(hr, old.caseId, {
    q: prefix.toLowerCase(),
    page: "1",
  });
  expect(first).toMatchObject({
    total: 105,
    page: 1,
    pageSize: 25,
    hasNext: true,
    detail: {
      caseId: old.caseId,
      employeeNo: old.employeeNo,
      employeeName: old.employeeName,
    },
  });
  expect(first.cases).toHaveLength(25);
  expect(first.cases.some((row) => row.id === old.caseId)).toBe(false);
  const second = await readSeverance(hr, old.caseId, { q: prefix, page: "2" });
  expect(second.detail).toEqual(first.detail);
  expect(
    second.cases.every(
      (row) => !first.cases.some((item) => item.id === row.id),
    ),
  ).toBe(true);
  const ending = await readSeverance(hr, old.caseId, {
    q: prefix,
    page: "999",
  });
  expect(ending).toMatchObject({ total: 105, page: 5, hasNext: false });
  expect(ending.cases).toHaveLength(5);
  expect(ending.cases.at(-1)?.id).toBe(old.caseId);
  const byName = await readSeverance(hr, null, { q: "  %_ 찾기 " });
  expect(byName).toMatchObject({ total: 1, cases: [{ id: old.caseId }] });
  const excluded = await readSeverance(hr, old.caseId, { q: prefix + "없음" });
  expect(excluded).toMatchObject({
    total: 0,
    cases: [],
    detail: { caseId: old.caseId, employeeNo: old.employeeNo },
  });
  await expect(
    readSeverance(hr, null, { q: "가".repeat(81) }),
  ).rejects.toMatchObject({ status: 422 });
  for (const page of ["0", "-1", "1e2", "2.1", "9007199254740999"])
    await expect(readSeverance(hr, null, { page })).rejects.toMatchObject({
      status: 422,
    });
  await expect(
    readSeverance(managerContext, old.caseId, { q: prefix }),
  ).rejects.toMatchObject({ status: 403 });
  await db
    .update(appUsers)
    .set({ dataScope: "ORG", orgId: org })
    .where(eq(appUsers.id, alternate));
  const limitedHr = await resolveActorContext(alternate);
  expect(
    limitedHr.permissions.has("retirement.manage") &&
      limitedHr.permissions.has("payroll.manage"),
  ).toBe(true);
  await expect(
    readSeverance(limitedHr, old.caseId, { q: prefix }),
  ).rejects.toMatchObject({ status: 403 });
});
