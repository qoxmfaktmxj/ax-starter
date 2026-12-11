import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  commandResults,
  dayWorkClosures,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  getEmployee,
  saveBatch,
} from "../../packages/server/employees/service";
import {
  financeJournals,
  financeLedgerEntries,
} from "../../packages/server/finance/tables";
import {
  readPayroll,
  readPayrollRegister,
  writePayroll,
} from "../../packages/server/payroll/service";
import { changePayrollProfile } from "../../packages/server/payroll-profiles/service";
import { payrollProfiles } from "../../packages/server/payroll-profiles/tables";
import { payrollRuns } from "../../packages/server/payroll/tables";
import { saveHrRegister } from "../../packages/server/hr-register/service";
import {
  hrAppointments,
  hrBasis,
} from "../../packages/server/hr-register/tables";
import {
  deleteKnownSalaryProfiles,
  seedKnownSalaryProfiles,
} from "./payroll-fixtures";

const orgId = randomUUID(),
  admin = randomUUID(),
  employee = randomUUID(),
  noBasis = randomUUID();
const otherOrg = randomUUID(),
  scopedManager = randomUUID();
const moveCode = "TR" + otherOrg.slice(0, 10).toUpperCase();
const identities = [admin, employee, noBasis];
const number = (id: string) => "SB" + id.slice(0, 12);
const employeeNo = number(employee);
const noBasisNo = number(noBasis);
const month = "2025-05";
const created: string[] = [];
const request = () => ({ requestId: randomUUID() });
const view = (month: string, code = employeeNo) =>
  new URLSearchParams({ mode: "manage", employeeNo: code, month });

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values({
      id: orgId,
      code: orgId.slice(0, 12),
      name: "기본급 효력 검사 조직",
    });
    await tx.insert(organizations).values({
      id: otherOrg,
      code: otherOrg.slice(0, 12),
      name: "이동 대상 조직",
    });
    await tx.insert(employees).values(
      identities.map((id) => ({
        id,
        employeeNo: number(id),
        orgId,
        hireDate: "2024-01-01",
        name: "가상 급여 사원",
        monthlySalary: "3100000",
      })),
    );
    await seedKnownSalaryProfiles(tx, [employee]);
    await tx.insert(appUsers).values([
      {
        id: admin,
        employeeId: admin,
        orgId,
        issuer: "salary-basis-test",
        subject: admin,
        roleCode: "HR_ADMIN",
        dataScope: "ALL",
      },
      {
        id: scopedManager,
        orgId: otherOrg,
        issuer: "salary-basis-test",
        subject: scopedManager,
        roleCode: "HR_ADMIN",
        dataScope: "ORG",
      },
      {
        id: employee,
        employeeId: employee,
        orgId,
        issuer: "salary-basis-test",
        subject: employee,
        roleCode: "PURCHASE_REQUESTER",
        dataScope: "SELF",
      },
    ]);
    await tx.insert(dayWorkClosures).values(
      [employee, noBasis].map((employeeId) => ({
        orgId,
        employeeId,
        month,
        days: [],
        version: "c".repeat(64),
        closedBy: admin,
      })),
    );
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    const all = [...identities, ...created];
    const runs = await tx
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(inArray(payrollRuns.employeeId, all));
    if (runs.length) {
      const ids = runs.map((run) => run.id);
      await tx
        .delete(financeLedgerEntries)
        .where(inArray(financeLedgerEntries.journalId, ids));
      await tx.delete(financeJournals).where(inArray(financeJournals.id, ids));
      await tx.delete(payrollRuns).where(inArray(payrollRuns.id, ids));
    }
    await deleteKnownSalaryProfiles(tx, all);
    await tx
      .delete(hrAppointments)
      .where(inArray(hrAppointments.employeeId, all));
    await tx.delete(hrBasis).where(eq(hrBasis.code, moveCode));
    await tx.delete(commandResults).where(eq(commandResults.actorId, admin));
    await tx
      .delete(dayWorkClosures)
      .where(inArray(dayWorkClosures.employeeId, all));
    await tx
      .delete(appUsers)
      .where(inArray(appUsers.id, [...all, scopedManager]));
    await tx.delete(employees).where(inArray(employees.id, all));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [orgId, otherOrg]));
  });
});

it("월중 안분은 확인을 요구하며 미래 변경, 현재 변경, 지급 확정 및 근거 공개를 구분한다", async () => {
  const manager = await resolveActorContext(admin);
  const self = await resolveActorContext(employee);
  async function schedule(effectiveFrom: string, monthlySalary: string) {
    return changePayrollProfile(manager, {
      ...request(),
      action: "schedule",
      employeeId: employee,
      effectiveFrom,
      monthlySalary,
      evidenceRef: "가상 계약서",
      reason: "합성 기본급 변경",
    });
  }
  async function basis(period = month) {
    const result = await readPayroll(manager, view(period));
    if (
      result.mode !== "manage" ||
      !result.salaryBasis ||
      result.salaryBasis.status === "blocked"
    )
      throw new Error("검사 급여 기준 조회 실패");
    return result.salaryBasis;
  }
  const before = await basis();
  expect(before).toMatchObject({
    status: "single",
    suggestedAmount: "3100000",
  });
  await schedule("2090-01-01", "9000000");
  expect((await basis()).version).toBe(before.version);
  await schedule("2025-05-11", "6200000");
  const split = await basis();
  expect(split).toMatchObject({
    status: "proration",
    suggestedAmount: "5200000",
    segments: [
      { from: "2025-05-01", to: "2025-05-10", monthlySalary: "3100000.00" },
      { from: "2025-05-11", to: "2025-05-31", monthlySalary: "6200000.00" },
    ],
  });
  expect(await basis("2025-04")).toMatchObject({
    status: "single",
    suggestedAmount: "3100000",
  });
  expect(await getEmployee(manager, employee)).toMatchObject({
    monthlySalary: "6200000.00",
  });
  const calculate = {
    ...request(),
    action: "calculate",
    employeeNo,
    month,
    rowVersion: null,
    payDate: month + "-25",
    statutoryVerification: "가상 공제 확인",
    amounts: [],
  };
  await expect(
    writePayroll(manager, { ...calculate, employeeNo: noBasisNo }),
  ).rejects.toMatchObject({ code: "PAYROLL_BASIS_REQUIRED" });
  await expect(
    writePayroll(manager, { ...calculate, salaryBasisVersion: before.version }),
  ).rejects.toMatchObject({ code: "PAYROLL_BASIS_STALE" });
  await expect(writePayroll(manager, calculate)).rejects.toMatchObject({
    code: "PAYROLL_PRORATION_REQUIRED",
  });
  const run = await writePayroll(manager, {
    ...calculate,
    salaryBasisVersion: split.version,
    salaryProration: {
      version: split.version,
      amount: "5100000",
      reference: "가상 안분 기준 승인",
    },
  });
  await schedule("2025-05-20", "6500000");
  expect(
    (await readPayrollRegister(manager, new URLSearchParams({ orgId, month })))
      .rows,
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ employeeNo, status: "stale" }),
    ]),
  );
  const finalize = {
    ...request(),
    action: "finalize",
    employeeNo,
    month,
    rowVersion: 1,
    reviewed: true,
  };
  await expect(writePayroll(manager, finalize)).rejects.toMatchObject({
    status: 409,
  });
  const latest = await basis();
  await writePayroll(manager, {
    ...calculate,
    ...request(),
    rowVersion: 1,
    salaryProration: {
      version: latest.version,
      amount: latest.suggestedAmount,
      reference: "가상 최종 안분 근거",
    },
  });
  await writePayroll(manager, { ...finalize, rowVersion: 2 });
  const [saved] = await db
    .select()
    .from(payrollRuns)
    .where(eq(payrollRuns.id, run.id));
  await expect(schedule("2025-05-25", "1000000")).rejects.toMatchObject({
    status: 409,
  });
  expect(
    (await db.select().from(payrollRuns).where(eq(payrollRuns.id, run.id)))[0],
  ).toEqual(saved);
  expect(saved.snapshot.salaryBasisEvidence).toMatchObject({
    baseAmount: latest.suggestedAmount,
    method: "reviewed-proration",
    reference: "가상 최종 안분 근거",
  });
  const statement = await readPayroll(
    self,
    new URLSearchParams({ mode: "self", month }),
  );
  expect(statement).toMatchObject({
    statement: { gross: latest.suggestedAmount },
  });
  expect(JSON.stringify(statement)).not.toContain("가상 최종 안분 근거");
});

it("사원관리의 기존 월급 수정은 차단하고 신규 입력은 급여 기준을 같은 요청에서 만든다", async () => {
  const manager = await resolveActorContext(admin);
  const changed = await saveBatch(manager, {
    ...request(),
    changes: [
      {
        kind: "update",
        rowId: employee,
        rowVersion: 1,
        values: { monthlySalary: "4500000" },
      },
    ],
  });
  expect(changed).toMatchObject({
    status: 422,
    result: { ok: false, rowErrors: [{ field: "monthlySalary" }] },
  });
  const input = {
    ...request(),
    changes: [
      {
        kind: "insert" as const,
        clientRowId: "new",
        values: {
          employeeNo: "NEW-" + randomUUID().slice(0, 8).toUpperCase(),
          orgId,
          name: "가상 신규 사원",
          position: "",
          hireDate: "2090-02-01",
          status: "ACTIVE" as const,
          email: "",
          monthlySalary: "3800000",
        },
      },
    ],
  };
  const inserted = await saveBatch(manager, input);
  if (!inserted.result.ok) throw new Error("검사 사원 등록 실패");
  const { rowId } = inserted.result.idMap[0];
  created.push(rowId);
  expect(await saveBatch(manager, input)).toEqual(inserted);
  expect(
    await db
      .select()
      .from(payrollProfiles)
      .where(eq(payrollProfiles.employeeId, rowId)),
  ).toEqual([
    expect.objectContaining({
      monthlySalary: "3800000.00",
      effectiveFrom: "2090-02-01",
      source: "BASELINE",
    }),
  ]);
});

it("실제 조직 이동 후 새 조직에는 이전 조직의 급여 원천과 부분월을 공개하지 않는다", async () => {
  const manager = await resolveActorContext(admin);
  const [foreign] = await db
    .select({ id: payrollProfiles.id })
    .from(payrollProfiles)
    .where(eq(payrollProfiles.employeeId, employee))
    .orderBy(payrollProfiles.effectiveFrom)
    .limit(1);
  const row = await getEmployee(manager, employee);
  const reason = await saveHrRegister(manager, {
    ...request(),
    action: "createBasis",
    kind: "REASON",
    code: moveCode,
    name: "검사 조직 이동",
  });
  await db
    .update(appUsers)
    .set({ employeeId: null })
    .where(eq(appUsers.id, employee));
  await saveHrRegister(manager, {
    ...request(),
    action: "applyAppointment",
    employeeId: employee,
    effectiveDate: "2025-06-15",
    orgId: otherOrg,
    positionId: null,
    gradeId: null,
    reasonId: reason.id,
    rowVersion: row.rowVersion,
  });
  await db
    .update(appUsers)
    .set({ employeeId: employee, orgId: otherOrg })
    .where(eq(appUsers.id, employee));
  const scoped = await resolveActorContext(scopedManager);
  expect(await getEmployee(scoped, employee)).toMatchObject({
    monthlySalary: "6500000.00",
  });
  for (const month of ["2025-05", "2025-06", "2025-07"]) {
    const detail = await readPayroll(scoped, view(month));
    expect(detail).toMatchObject({
      monthlySalary: null,
      salaryBasis: { status: "blocked" },
      statement: null,
    });
    expect(JSON.stringify(detail)).not.toContain("6500000");
    expect(JSON.stringify(detail)).not.toContain(foreign.id);
    const register = await readPayrollRegister(
      scoped,
      new URLSearchParams({ orgId: otherOrg, month }),
    );
    const item = register.rows.find(
      (candidate) => candidate.employeeNo === employeeNo,
    );
    expect(item).toMatchObject({
      status: "blocked",
      statement: null,
      salaryBasis: { status: "blocked" },
    });
    expect(JSON.stringify(item)).not.toContain(foreign.id);
  }
  await changePayrollProfile(manager, {
    ...request(),
    action: "schedule",
    employeeId: employee,
    effectiveFrom: "2025-09-01",
    monthlySalary: "4800000",
    evidenceRef: "가상 새 조직 기준",
    reason: "가상 조직 이동 이후 독립 기준",
  });
  expect(await readPayroll(scoped, view("2025-09"))).toMatchObject({
    salaryBasis: { status: "single", suggestedAmount: "4800000" },
    monthlySalary: "4800000",
  });
  expect(await readPayroll(manager, view("2025-05"))).toMatchObject({
    statement: { status: "finalized" },
  });
  const self = await resolveActorContext(employee);
  expect(
    await readPayroll(
      self,
      new URLSearchParams({ mode: "self", month: "2025-05" }),
    ),
  ).toMatchObject({ statement: { status: "finalized" } });
});
