import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  payrollProfileCommand,
  type PayrollProfileCommand,
} from "../../packages/contracts/payroll-profiles";
import { monthEnd, shiftDay } from "../../packages/core/day-work";
import { api, type Client, db, RawBody } from "./harness";
import {
  deleteKnownSalaryProfiles,
  denied,
  expectProfileCommand,
  invalid,
  missing,
  payrollRequest,
  payrollUser,
  profilePath,
  savedProfile,
} from "./fixtures/payroll";

const orgId = randomUUID(),
  otherOrgId = randomUUID();
const employeeId = randomUUID(),
  newEmployeeId = randomUUID();
const employeeNo = "APISAL75A";
const people = [employeeId, newEmployeeId];
const users = {} as Record<
  "admin" | "outsider" | "member",
  Awaited<ReturnType<typeof payrollUser>>
>;
const conflict = { status: 409, code: "PAYROLL_PROFILE_CONFLICT" };
let createdOrgs = false,
  createdPeople = false;
beforeAll(async () => {
  await db.query(
    "insert into organizations(id,code,name) values ($1,'APISAL75A','기본급 검증 조직'), ($2,'APISAL75B','외부 조직')",
    [orgId, otherOrgId],
  );
  createdOrgs = true;
  await db.query(
    `insert into employees(id,org_id,employee_no,name,hire_date,monthly_salary)
       values ($1,$2,$3,'소급 검증 사원','2023-01-01','99999999'),($4,$2,'APISAL75B','등록 기준 검증 사원','2023-01-01','3000000.50')`,
    [employeeId, orgId, employeeNo, newEmployeeId],
  );
  createdPeople = true;
  users.admin = await payrollUser("api-sal-admin", "HR_ADMIN", "ALL", orgId);
  users.outsider = await payrollUser(
    "api-sal-foreign",
    "HR_ADMIN",
    "ORG",
    otherOrgId,
  );
  users.member = await payrollUser(
    "api-sal-member",
    "ORG_MANAGER",
    "ORG",
    orgId,
    employeeId,
  );
});
afterAll(async () => {
  if (createdPeople) {
    await deleteKnownSalaryProfiles(people);
    await db.query("delete from payroll_runs where employee_id=$1", [
      employeeId,
    ]);
  }
  await db.query("delete from command_results where actor_id=any($1)", [
    Object.values(users).map((user) => user.actorId),
  ]);
  await api.cleanup();
  if (createdPeople)
    await db.query("delete from employees where id=any($1)", [people]);
  if (createdOrgs)
    await db.query("delete from organizations where id=any($1)", [
      [orgId, otherOrgId],
    ]);
});

const employee = z.strictObject({
  id: z.uuid(),
  employeeNo: z.string(),
  name: z.string(),
  orgName: z.string(),
});
const profile = savedProfile.extend({
  effectiveFrom: z.iso.date(),
  monthlySalary: z.string(),
  evidenceRef: z.string(),
  reason: z.string(),
  status: z.enum(["ACTIVE", "CANCELLED"]),
  source: z.enum(["BASELINE", "HR"]),
  canCancel: z.boolean(),
  createdAt: z.iso.datetime(),
  cancelledAt: z.iso.datetime().nullable(),
  cancellationReason: z.string().nullable(),
});
const view = z.strictObject({
  today: z.iso.date(),
  asOf: z.iso.date(),
  employees: z.array(employee),
  selected: employee.nullable(),
  activeProfile: profile.nullable(),
  history: z.array(profile),
  canWrite: z.boolean(),
  hasNextPage: z.boolean(),
});
async function read(client: Client, query: Record<string, string>) {
  return view.parse(
    await payrollRequest(
      client,
      profilePath + "?" + new URLSearchParams(query),
    ),
  );
}
async function change(client: Client, body: unknown) {
  return savedProfile.parse(await payrollRequest(client, profilePath, body));
}
function schedule(
  effectiveFrom: string,
  monthlySalary = "3000000",
): PayrollProfileCommand & { action: "schedule" } {
  return {
    action: "schedule",
    requestId: randomUUID(),
    employeeId,
    effectiveFrom,
    monthlySalary,
    reason: "검증 기본급",
    evidenceRef: "HR-PAY-2024",
  };
}

it("출처, JSON 형식, 인증, 입력값과 급여 관리 권한을 순서대로 검증한다", async () => {
  const anon = api.anonymous();
  await expect(payrollRequest(anon, profilePath)).rejects.toMatchObject({
    status: 401,
  });
  await expect(
    payrollRequest(
      anon,
      profilePath,
      {},
      { origin: "https://invalid.example", "content-type": "text/plain" },
    ),
  ).rejects.toMatchObject(denied);
  await expect(
    payrollRequest(anon, profilePath, {}, { "content-type": "text/plain" }),
  ).rejects.toMatchObject({ ...invalid, message: "JSON 요청이 필요합니다" });
  await expect(change(anon, {})).rejects.toMatchObject({ status: 401 });
  const member = users.member.client;
  await expect(change(member, new RawBody("{"))).rejects.toMatchObject({
    ...invalid,
    issues: expect.any(Array),
  });
  await expect(
    read(member, { asOf: "2026-02-30", page: "0" }),
  ).rejects.toMatchObject({ ...invalid, details: expect.any(Object) });
  await expect(read(member, { employeeId })).rejects.toMatchObject(denied);
  await expect(change(member, schedule("2024-04-01"))).rejects.toMatchObject(
    denied,
  );
  const deniedAudit = await db.query(
    "select outcome from audit_events where actor_id=$1 and action='payroll.profile.schedule' and outcome='DENIED'",
    [users.member.actorId],
  );
  expect(deniedAudit.rows).toHaveLength(1);
});

// 두 명령 모두 optional, default, 배열이 없다. 문자열 trim과 원 단위 소수 표기를 구분한다.
it("기존 급여의 과거 효력을 추정하지 않고 날짜 경계, 예약 취소, 재전송과 확정월을 보호한다", async () => {
  const {
    admin: { client: admin, actorId },
    outsider: { client: outsider },
  } = users;
  const overview = (asOf?: string) =>
    read(admin, {
      employee: employeeNo,
      employeeId,
      ...(asOf ? { asOf } : {}),
    });
  const firstView = await overview();
  expect(firstView).toMatchObject({
    employees: [{ id: employeeId }],
    selected: { id: employeeId },
    activeProfile: null,
    history: [],
    canWrite: true,
    hasNextPage: false,
  });
  const { today } = firstView;
  await expect(
    read(admin, { employee: " " + employeeNo + " " }),
  ).resolves.toMatchObject({
    selected: null,
    employees: [{ id: employeeId }],
    asOf: today,
  });
  await expect(change(admin, schedule("2022-12-31"))).rejects.toMatchObject({
    ...invalid,
    message: "입사일과 마지막 재직일 사이의 효력일을 입력하세요.",
  });
  // 등록 시점 기준과 구간 해석 함수의 직접 검사는 crates/pay/tests/basis.rs에서 실행한다.
  await db.query(
    `insert into payroll_profiles(employee_id,org_id,monthly_salary,created_by,effective_from,source,evidence_ref,reason)
     select id,org_id,monthly_salary,$1,$2,'BASELINE','employee.registration','사원 등록 시 확인한 기본급' from employees where id=$3`,
    [actorId, today, newEmployeeId],
  );
  const corrected = shiftDay(monthEnd(today), 1);
  const correction = { ...schedule(corrected), employeeId: newEmployeeId };
  await expect(
    change(admin, { ...correction, monthlySalary: "3000000.01" }),
  ).rejects.toMatchObject({
    ...invalid,
    issues: [{ path: ["monthlySalary"] }],
  });
  await expect(
    change(admin, { ...correction, monthlySalary: "3000001.00" }),
  ).resolves.toMatchObject({ rowVersion: 1 });
  await expect(
    read(admin, { employeeId: newEmployeeId, asOf: shiftDay(today, -1) }),
  ).resolves.toMatchObject({ activeProfile: null });
  await expect(
    read(admin, { employeeId: newEmployeeId, asOf: today }),
  ).resolves.toMatchObject({
    activeProfile: {
      monthlySalary: "3000000.50",
      source: "BASELINE",
      canCancel: false,
    },
  });
  await expect(
    read(admin, { employeeId: newEmployeeId, asOf: corrected }),
  ).resolves.toMatchObject({
    activeProfile: {
      monthlySalary: "3000001.00",
      source: "HR",
      canCancel: true,
    },
  });
  const first = await change(admin, schedule("2024-03-01"));
  const second = await change(admin, schedule("2024-03-16", "3300000"));
  expect((await overview("2024-03-15")).activeProfile).toMatchObject({
    id: first.id,
    monthlySalary: "3000000.00",
  });
  expect((await overview("2024-03-16")).activeProfile).toMatchObject({
    id: second.id,
    monthlySalary: "3300000.00",
  });
  await expect(read(admin, { employeeId, page: "2" })).resolves.toMatchObject({
    history: [],
    activeProfile: { id: second.id },
    hasNextPage: false,
  });
  await expect(read(outsider, { employee: employeeNo })).resolves.toMatchObject(
    { employees: [] },
  );
  await expect(read(outsider, { employeeId })).rejects.toMatchObject(missing);
  await expect(change(outsider, schedule("2024-04-01"))).rejects.toMatchObject(
    missing,
  );

  const futureDate = shiftDay(today, 40);
  const future = schedule(futureDate, "4000000");
  const [a, b] = await Promise.all([
    change(admin, future),
    change(admin, future),
  ]);
  expect(a).toEqual(b);
  await expect(
    change(admin, {
      ...future,
      reason: " 검증 기본급 ",
      evidenceRef: " HR-PAY-2024 ",
      monthlySalary: " 4000000 ",
    }),
  ).resolves.toEqual(a);
  for (const monthlySalary of ["4000000.00", "5000000"]) {
    await expect(
      change(admin, { ...future, monthlySalary }),
    ).rejects.toMatchObject({
      ...conflict,
      message: "요청 ID가 다른 내용에 사용되었습니다.",
    });
  }
  await expect(
    change(admin, { ...future, requestId: randomUUID() }),
  ).rejects.toMatchObject(conflict);
  await expectProfileCommand(
    actorId,
    "payroll.profile",
    payrollProfileCommand.parse(future),
    a,
    employeeId,
  );
  expect((await overview()).activeProfile?.id).toBe(second.id);
  expect((await overview(futureDate)).activeProfile).toMatchObject({
    id: a.id,
    canCancel: true,
  });
  const cancel = {
    action: "cancel",
    profileId: a.id,
    rowVersion: 1,
    requestId: randomUUID(),
    reason: "가상 예약 취소",
  };
  await expect(change(outsider, cancel)).rejects.toMatchObject(missing);
  await expect(
    change(admin, { ...cancel, rowVersion: 2 }),
  ).rejects.toMatchObject({
    ...conflict,
    message: "기본급 이력이 변경되었습니다. 다시 조회하세요.",
  });
  const cancelled = await change(admin, cancel);
  expect(cancelled).toEqual({ id: a.id, rowVersion: 2 });
  await expect(change(admin, cancel)).resolves.toEqual(cancelled);
  await expect(
    change(admin, { ...cancel, reason: " 가상 예약 취소 " }),
  ).resolves.toEqual(cancelled);
  await expect(
    change(admin, { ...cancel, reason: "변경" }),
  ).rejects.toMatchObject(conflict);
  await expect(
    change(admin, { ...cancel, requestId: randomUUID() }),
  ).rejects.toMatchObject(conflict);
  await expectProfileCommand(
    actorId,
    "payroll.profile",
    payrollProfileCommand.parse(cancel),
    cancelled,
    employeeId,
  );
  const after = await overview(futureDate);
  expect(after.history).toContainEqual(
    expect.objectContaining({
      id: a.id,
      status: "CANCELLED",
      canCancel: false,
      cancellationReason: cancel.reason,
    }),
  );
  expect(after.activeProfile?.id).toBe(second.id);
  await expect(
    change(admin, { ...future, requestId: randomUUID() }),
  ).resolves.toMatchObject({ rowVersion: 1 });
  await expect(
    change(admin, { ...cancel, requestId: randomUUID(), profileId: second.id }),
  ).rejects.toMatchObject(conflict);

  const snapshot = {
    employeeNo,
    employeeName: "가상 사원",
    payDate: "2024-03-31",
    statutoryVerification: "가상 검증",
    benefits: [],
    attendance: {
      version: "legacy",
      closedAt: "2024-03-31T12:00:00.000Z",
      plannedMinutes: 0,
      workedMinutes: 0,
    },
    amounts: [],
    gross: "3300000",
    deductions: "0",
    net: "3300000",
  };
  const finalized = await db.query(
    "insert into payroll_runs(employee_id,org_id,month,snapshot,finalized_at) values ($1,$2,'2024-03',$3,now()) returning id",
    [employeeId, orgId, snapshot],
  );
  await expect(
    change(admin, schedule("2024-03-11", "3100000")),
  ).rejects.toMatchObject({
    ...conflict,
    message: "확정 급여에 영향이 있습니다. 별도 차액 또는 정정으로 처리하세요.",
  });
  await expect(
    change(admin, schedule("2024-04-01", "3100000")),
  ).resolves.toMatchObject({ rowVersion: 1 });
  const unchanged = await db.query(
    "select snapshot from payroll_runs where id=$1",
    [finalized.rows[0].id],
  );
  expect(unchanged.rows).toEqual([{ snapshot }]);
  const audits = await db.query(
    "select action,outcome from audit_events where actor_id=$1 and action='payroll.profile.read' and subject_ids=jsonb_build_array($2::text)",
    [actorId, employeeId],
  );
  expect(audits.rows).toContainEqual({
    action: "payroll.profile.read",
    outcome: "SUCCESS",
  });
});
