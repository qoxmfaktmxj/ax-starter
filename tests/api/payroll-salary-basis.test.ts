import { beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { db, type Client, expectUpstream } from "./harness";
import { seedKnownSalaryProfiles, savedProfile } from "./fixtures/payroll";
import { timeRequest } from "./time-fixtures";
import {
  payrollRunFixture,
  newRequest as request,
  readPayroll,
  readPayrollRegister,
  writePayroll,
} from "./fixtures/payroll-runs";
const f = payrollRunFixture("APIBAS77", 3);
const { orgId, otherOrg, created } = f;
const [boss, staff, missingBasis] = f.people;
const employee = staff.id,
  employeeNo = staff.employeeNo,
  noBasisNo = missingBasis.employeeNo;
let admin: Awaited<ReturnType<typeof f.user>>,
  member: typeof admin,
  scopedManager: typeof admin;
const moveCode = "PAY-MOVE77";
const month = "2025-05";
const view = (month: string, code = employeeNo) =>
  new URLSearchParams({ mode: "manage", employeeNo: code, month });
beforeAll(async () => {
  for (const person of f.people)
    await f.add(person, "가상 급여 사원", orgId, "3100000", "2024-01-01");
  await seedKnownSalaryProfiles([employee]);
  admin = await f.user("admin", "HR_ADMIN", "ALL", orgId, boss.id);
  scopedManager = await f.user("other", "HR_ADMIN", "ORG", otherOrg);
  member = await f.user("staff", "PURCHASE_REQUESTER", "SELF", orgId, employee);
  for (const person of [staff, missingBasis])
    await f.close(person.id, month, admin.actorId, [], "c");
});
async function getEmployee(client: Client, id: string) {
  return z
    .object({
      id: z.uuid(),
      monthlySalary: z.string().nullable(),
      rowVersion: z.int(),
    })
    .parse(await timeRequest(client, "/api/employees/" + id));
}
async function saveBatch(client: Client, body: unknown) {
  const path = "/api/employees/batch";
  const response = await client.request("POST", path, body);
  expectUpstream(response, path);
  const result = z
    .discriminatedUnion("ok", [
      z.object({
        ok: z.literal(true),
        idMap: z.array(z.object({ rowId: z.uuid(), clientRowId: z.string() })),
      }),
      z.object({
        ok: z.literal(false),
        rowErrors: z.array(z.object({ field: z.string().optional() })),
      }),
    ])
    .parse(response.body);
  expect(response.status).toBe(result.ok ? 200 : 422);
  return { status: response.status, result };
}
async function saveHrRegister(client: Client, body: unknown) {
  return z
    .strictObject({ id: z.uuid() })
    .parse(await timeRequest(client, "/api/hr-register", body));
}
// 월중 안분 버전은 이력 ID까지 해시하므로 이 시험에서 저장한 이력만 같은 가상 ID로 맞춘다.
async function changePayrollProfile(
  client: Client,
  body: {
    effectiveFrom: string;
    employeeId: string;
    requestId: string;
    action: string;
    monthlySalary: string;
    evidenceRef: string;
    reason: string;
  },
) {
  const saved = savedProfile.parse(
    await timeRequest(client, "/api/payroll-profiles", body),
  );
  const fixed =
    "77000000-0000-4000-8000-0077" + body.effectiveFrom.replaceAll("-", "");
  const changed = await db.query(
    "update payroll_profiles set id=$1 where id=$2 and employee_id=$3 and source='HR' and effective_from=$4",
    [fixed, saved.id, employee, body.effectiveFrom],
  );
  expect(changed.rowCount).toBe(1);
}
it("월중 안분은 확인을 요구하며 미래 변경, 현재 변경, 지급 확정 및 근거 공개를 구분한다", async () => {
  const manager = admin.client;
  const self = member.client;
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
  await expect(
    writePayroll(manager, {
      ...request(),
      action: "calculate",
      employeeNo,
      month,
      rowVersion: null,
      payDate: month + "-25",
      statutoryVerification: "가상 공제 확인",
      amounts: [],
      salaryProration: {
        version: before.version,
        amount: before.suggestedAmount,
        reference: "단일 기준 안분 시도",
      },
    }),
  ).rejects.toMatchObject({
    status: 422,
    code: "PAYROLL_PRORATION_NOT_APPLICABLE",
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
  const frozen = async () =>
    (await db.query("select * from payroll_runs where id=$1", [run.id]))
      .rows[0];
  const saved = await frozen();
  await expect(schedule("2025-05-25", "1000000")).rejects.toMatchObject({
    status: 409,
  });
  expect(await frozen()).toEqual(saved);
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
  const manager = admin.client;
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
          employeeNo: "NEW-APIBAS77",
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
    (
      await db.query(
        'select monthly_salary as "monthlySalary",effective_from::text as "effectiveFrom",source from payroll_profiles where employee_id=$1',
        [rowId],
      )
    ).rows,
  ).toEqual([
    expect.objectContaining({
      monthlySalary: "3800000.00",
      effectiveFrom: "2090-02-01",
      source: "BASELINE",
    }),
  ]);
});

it("실제 조직 이동 후 새 조직에는 이전 조직의 급여 원천과 부분월을 공개하지 않는다", async () => {
  const manager = admin.client;
  const [foreign] = (
    await db.query(
      "select id from payroll_profiles where employee_id=$1 order by effective_from limit 1",
      [employee],
    )
  ).rows;
  const row = await getEmployee(manager, employee);
  const reason = await saveHrRegister(manager, {
    ...request(),
    action: "createBasis",
    kind: "REASON",
    code: moveCode,
    name: "검사 조직 이동",
  });
  f.basisIds.push(reason.id);
  await db.query("update app_users set employee_id=null where id=$1", [
    member.actorId,
  ]);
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
  await db.query("update app_users set employee_id=$1,org_id=$2 where id=$3", [
    employee,
    otherOrg,
    member.actorId,
  ]);
  const scoped = scopedManager.client;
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
  const self = member.client;
  expect(
    await readPayroll(
      self,
      new URLSearchParams({ mode: "self", month: "2025-05" }),
    ),
  ).toMatchObject({ statement: { status: "finalized" } });
});
