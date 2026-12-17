import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import type { WorkDay } from "../../packages/contracts/day-work";
import { db, type Client } from "./harness";
import { timeRequest } from "./time-fixtures";
import {
  account,
  assignFixed,
  changeLeave,
  changeWork,
  cleanupPeople,
  closeWorkRegime,
  readWork,
  readWorkRegimes,
} from "./regime-fixtures";

const orgId = randomUUID(),
  admin = randomUUID(),
  staff = randomUUID(),
  flexible = randomUUID();
const ids = [admin, staff, flexible];
const employeeNo = "APIWRP1",
  flexNo = "APIWRP2",
  leaveCode = "APIWRP-S",
  flexLeaveCode = "APIWRP-F";
let manager: Client, standard: Client, flex: Client;
let managerId: string, staffActor: string, flexActor: string;
const january = "2025-01",
  february = "2025-02",
  janDay = january + "-06",
  febDay = february + "-03";
beforeAll(async () => {
  await db.query(
    "insert into organizations(id,code,name) values ($1,'APIWRP','근무제 급여 검사 조직')",
    [orgId],
  );
  for (const [index, id] of ids.entries()) {
    await db.query(
      "insert into employees(id,org_id,employee_no,name,hire_date,monthly_salary) values ($1,$2,$3,'근무제 검사 사원','2022-01-01','3200000')",
      [id, orgId, "APIWRP" + index],
    );
    // 급여 기준 버전에 포함되는 프로필 ID는 같은 가상 값으로 고정한다.
    await db.query(
      `insert into payroll_profiles (id,employee_id,org_id,effective_from,monthly_salary,source,evidence_ref,reason)
    select $2,id,org_id,hire_date,monthly_salary,'BASELINE','합성 급여 근거','검사에 알려진 급여 기준' from employees where id=$1`,
      [id, "ab530000-0000-4000-8000-00000000000" + index],
    );
  }
  ({ client: manager, actorId: managerId } = await account(
    "api-wrp-admin",
    "HR_ADMIN",
    orgId,
    admin,
  ));
  ({ client: standard, actorId: staffActor } = await account(
    "api-wrp-staff",
    "PURCHASE_REQUESTER",
    orgId,
    staff,
  ));
  ({ client: flex, actorId: flexActor } = await account(
    "api-wrp-flex",
    "PURCHASE_REQUESTER",
    orgId,
    flexible,
  ));
});
afterAll(async () => {
  await db.query(
    "delete from finance_ledger_entries where journal_id in (select id from payroll_runs where employee_id=any($1))",
    [ids],
  );
  await db.query(
    "delete from finance_journals where id in (select id from payroll_runs where employee_id=any($1))",
    [ids],
  );
  await db.query("delete from payroll_runs where employee_id=any($1)", [ids]);
  await db.query("delete from payroll_profiles where employee_id=any($1)", [
    ids,
  ]);
  await db.query("delete from leave_requests where employee_id=any($1)", [ids]);
  await db.query("delete from leave_grants where employee_id=any($1)", [ids]);
  await db.query(
    `delete from leave_policies where code=any($1) and id in (select (result->>'id')::uuid from command_results where actor_id=$2 and operation='leave.change')`,
    [[leaveCode, flexLeaveCode], managerId],
  );
  await db.query("delete from work_calendar_days where org_id=$1", [orgId]);
  await cleanupPeople(
    ids,
    [orgId],
    [managerId, staffActor, flexActor].filter(Boolean),
  );
});
const writePayroll = async (c: Client, body: unknown) =>
  z.object({ id: z.uuid() }).parse(await timeRequest(c, "/api/payroll", body));
const readPayroll = (c: Client, query: URLSearchParams) =>
  timeRequest(c, "/api/payroll?" + query);
const req = () => ({ requestId: randomUUID() });

it("선택근로 휴가에 표준일을 적용하고 월 급여와 기간 정산을 양쪽 순서로 확정한다", async () => {
  const self = standard;
  const { id: assignmentId } = await assignFixed(manager, {
    ...req(),
    employeeNo,
    assignment: {
      kind: "SELECTIVE_RND",
      from: january + "-01",
      to: february + "-28",
      workRulesRef: "가상 취업규칙",
      agreementRef: "가상 서면합의",
      agreementDate: "2024-12-20",
      eligibilityConfirmed: true,
      standardDayMinutes: 480,
      agreedTotalMinutes: 1020,
      days: [
        {
          date: janDay,
          start: "08:00",
          end: "18:00",
          breakStart: "12:00",
          breakEnd: "13:00",
        },
        {
          date: febDay,
          start: "09:00",
          end: "18:00",
          breakStart: "12:00",
          breakEnd: "13:00",
        },
      ],
    },
  });
  expect(assignmentId).toBeTruthy();
  await expect(
    changeWork(manager, {
      type: "assign",
      id: randomUUID(),
      employeeNo,
      plan: {
        from: janDay,
        to: janDay,
        weekdays: [1],
        daysOff: [],
        start: "09:00",
        end: "18:00",
        breakStart: "12:00",
        breakEnd: "13:00",
      },
    }),
  ).rejects.toMatchObject({ status: 409 });
  const { id: policyId } = await changeLeave(manager, {
    ...req(),
    action: "createPolicy",
    year: 2025,
    code: leaveCode,
    name: "가상 휴가",
    unit: 30,
  });
  await changeLeave(manager, {
    ...req(),
    action: "grant",
    policyId,
    employeeId: staff,
    minutes: 1000,
  });
  const { id: full } = await changeLeave(self, {
    ...req(),
    action: "request",
    policyId,
    date: janDay,
    start: "08:00",
    end: "18:00",
    reason: "전일 휴가",
  });
  const { id: partial } = await changeLeave(self, {
    ...req(),
    action: "request",
    policyId,
    date: febDay,
    start: "09:00",
    end: "11:00",
    reason: "분 단위 휴가",
  });
  const { rows: requests } = await db.query(
    "select minutes from leave_requests where id=any($1) order by leave_date",
    [[full, partial]],
  );
  expect(requests.map(({ minutes }) => minutes)).toEqual([480, 120]);
  for (const leaveId of [full, partial])
    await changeLeave(manager, {
      ...req(),
      action: "approve",
      leaveId,
      rowVersion: 1,
    });

  const cash = await readWork(manager, employeeNo, janDay);
  expect(cash.month.find((day) => day.date === janDay)).toMatchObject({
    planned: 540,
    leaveMinutes: 540,
    approvedAbsenceSegments: [
      { start: 480, end: 720 },
      { start: 780, end: 1080 },
    ],
    status: "leave",
    regime: { assignmentId, standardDayMinutes: 480 },
  });
  expect(cash.month.find((day) => day.date === january + "-07")).toMatchObject({
    scheduled: false,
    status: "rest",
    regime: { assignmentId },
  });
  await changeWork(manager, {
    type: "close",
    employeeNo,
    month: january,
    version: cash.version,
  });
  const pay = {
    ...req(),
    action: "calculate",
    employeeNo,
    month: january,
    rowVersion: null,
    payDate: january + "-25",
    statutoryVerification: "가상 확인",
    amounts: [],
  };
  const { id: runId } = await writePayroll(manager, pay);
  await writePayroll(manager, {
    ...req(),
    action: "finalize",
    employeeNo,
    month: january,
    rowVersion: 1,
    reviewed: true,
  });
  expect(
    (
      await db.query(
        "select assignment_id from work_regime_settlements where assignment_id=$1",
        [assignmentId],
      )
    ).rows,
  ).toEqual([]);
  const fix = randomUUID();
  await changeWork(self, {
    type: "request",
    id: fix,
    day: febDay,
    reason: "가상 타각 정정",
    entries: [
      { kind: "IN", time: "11:00" },
      { kind: "BREAK", time: "12:00" },
      { kind: "RESUME", time: "13:00" },
      { kind: "OUT", time: "18:00" },
    ],
  });
  await changeWork(manager, {
    type: "decide",
    id: fix,
    employeeNo,
    approve: true,
  });
  const { review } = await readWorkRegimes(manager, employeeNo, febDay);
  expect(review).toMatchObject({
    canClose: true,
    actualMinutes: 360,
    paidAbsenceMinutes: 0,
  });
  await closeWorkRegime(manager, {
    ...req(),
    employeeNo,
    assignmentId,
    version: review!.version,
  });
  await expect(
    changeLeave(self, {
      ...req(),
      action: "cancel",
      leaveId: partial,
      rowVersion: 2,
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    changeWork(self, {
      type: "request",
      id: randomUUID(),
      day: febDay,
      reason: "확정 후 재요청",
      entries: [{ kind: "IN", time: "09:00" }],
    }),
  ).rejects.toMatchObject({ status: 409 });

  const feb = await readWork(manager, employeeNo, febDay);
  expect(feb.canClose).toBe(true);
  expect(feb.monthly).toMatchObject({
    planned: 480,
    worked: 360,
    leaveMinutes: 120,
  });
  await changeWork(manager, {
    type: "close",
    employeeNo,
    month: february,
    version: feb.version,
  });
  const [closedFebruary] = (
    await db.query<{ days: WorkDay[] }>(
      "select days from day_work_closures where employee_id=$1 and month=$2",
      [staff, february],
    )
  ).rows;
  expect(closedFebruary.days.find((day) => day.date === febDay)).toMatchObject({
    approvedAbsenceSegments: [{ start: 540, end: 660 }],
    events: [
      { kind: "IN", at: new Date(febDay + "T11:00:00+09:00").toISOString() },
      { kind: "BREAK", at: new Date(febDay + "T12:00:00+09:00").toISOString() },
      {
        kind: "RESUME",
        at: new Date(febDay + "T13:00:00+09:00").toISOString(),
      },
      { kind: "OUT", at: new Date(febDay + "T18:00:00+09:00").toISOString() },
    ],
  });
  expect(
    closedFebruary.days.find((day) => day.date === february + "-04")
      ?.approvedAbsenceSegments,
  ).toEqual([]);
  await writePayroll(manager, {
    ...pay,
    ...req(),
    month: february,
    payDate: february + "-25",
  });
  expect(
    await readPayroll(
      manager,
      new URLSearchParams({ mode: "manage", employeeNo, month: february }),
    ),
  ).toMatchObject({
    workRegimes: [
      {
        assignmentId,
        plannedMinutes: 480,
        workedMinutes: 360,
        approvedLeaveMinutes: 120,
      },
    ],
    statement: { net: "3200000" },
  });
  const [finalized] = (
    await db.query("select snapshot from payroll_runs where id=$1", [runId])
  ).rows;
  expect(finalized.snapshot).toMatchObject({
    net: "3200000",
    workRegimes: [
      {
        assignmentId,
        from: january + "-01",
        to: january + "-31",
        plannedMinutes: 540,
        workedMinutes: 0,
        approvedLeaveMinutes: 540,
      },
    ],
  });
  expect((await readWork(manager, employeeNo, janDay)).version).toBe(
    cash.version,
  );
});

it("탄력 사전 계획 우선 및 명시적 휴무를 월 근태에 보존한다", async () => {
  const self = flex;
  const { id } = await assignFixed(manager, {
    ...req(),
    employeeNo: flexNo,
    assignment: {
      kind: "FLEXIBLE_2_WEEK",
      from: january + "-13",
      to: january + "-26",
      workRulesRef: "가상 취업규칙",
      wageProtectionRef: "가상 임금보전",
      eligibilityConfirmed: true,
      days: [
        {
          date: january + "-13",
          start: "08:00",
          end: "17:00",
          breakStart: "12:00",
          breakEnd: "13:00",
        },
      ],
    },
  });
  await db.query(
    `insert into work_calendar_days(org_id,date,kind,name,saved_by) values ($1,'2025-01-13','HOLIDAY','합성 조직 휴일',$2),($1,'2025-01-14','WORKDAY','합성 조직 근무일',$2)`,
    [orgId, managerId],
  );
  const work = await readWork(manager, flexNo, january + "-13");
  expect(work.month.find((day) => day.date === january + "-13")).toMatchObject({
    scheduled: true,
    planned: 480,
    regime: { assignmentId: id },
  });
  expect(work.month.find((day) => day.date === january + "-14")).toMatchObject({
    scheduled: false,
    planned: 0,
    status: "rest",
    regime: { assignmentId: id },
  });
  const policy = await changeLeave(manager, {
    ...req(),
    action: "createPolicy",
    year: 2025,
    code: flexLeaveCode,
    name: "가상 탄력 휴가",
    unit: 30,
  });
  await changeLeave(manager, {
    ...req(),
    action: "grant",
    policyId: policy.id,
    employeeId: flexible,
    minutes: 1000,
  });
  await expect(
    changeLeave(self, {
      ...req(),
      action: "request",
      policyId: policy.id,
      date: january + "-14",
      start: "08:00",
      end: "10:00",
      reason: "명시 휴무 검사",
    }),
  ).rejects.toMatchObject({ status: 422 });

  const correction = randomUUID();
  await changeWork(self, {
    id: correction,
    type: "request",
    day: january + "-13",
    reason: "합성 근무타각",
    entries: [
      { kind: "IN", time: "08:00" },
      { kind: "BREAK", time: "12:00" },
      { kind: "RESUME", time: "13:00" },
      { kind: "OUT", time: "17:00" },
    ],
  });
  await changeWork(manager, {
    type: "decide",
    id: correction,
    employeeNo: flexNo,
    approve: true,
  });
  const date = january + "-13";
  const monthly = await readWork(manager, flexNo, date);
  const cycle = (await readWorkRegimes(manager, flexNo, date)).review;
  expect(cycle?.canClose).toBe(true);
  // 월마감이 먼저 사원 잠금을 기다리게 하여 두 마감의 순서를 기준선과 같게 유지한다.
  const blocker = await db.connect();
  const race = { "x-ax-test-race": "month-regime" };
  async function closeBoth() {
    try {
      await blocker.query("begin");
      await blocker.query("select id from employees where id=$1 for update", [
        flexible,
      ]);
      const monthlyClose = changeWork(
        manager,
        {
          type: "close",
          employeeNo: flexNo,
          month: january,
          version: monthly.version,
        },
        race,
      );
      await expect
        .poll(
          async () =>
            (
              await blocker.query(
                "select exists (select from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid))) as waiting",
              )
            ).rows[0].waiting,
          { timeout: 3000 },
        )
        .toBe(true);
      return Promise.allSettled([
        monthlyClose,
        closeWorkRegime(
          manager,
          {
            ...req(),
            employeeNo: flexNo,
            assignmentId: id,
            version: cycle!.version,
          },
          race,
        ),
      ]);
    } finally {
      await blocker.query("rollback");
      blocker.release();
    }
  }
  const [monthClose, regimeClose] = await closeBoth();
  expect(monthClose.status).toBe("fulfilled");
  expect(regimeClose).toMatchObject({
    status: "rejected",
    reason: {
      status: 409,
      code: "CONFLICT",
      message: "정산 근거가 변경되었습니다. 다시 조회하세요.",
    },
  });
  const latest = (await readWorkRegimes(manager, flexNo, date)).review!;
  expect(latest.version).not.toBe(cycle!.version);
  await closeWorkRegime(manager, {
    ...req(),
    employeeNo: flexNo,
    assignmentId: id,
    version: latest.version,
  });
  expect(
    (await readWorkRegimes(manager, flexNo, date)).review?.closedAt,
  ).toBeTruthy();
  expect((await readWork(manager, flexNo, date)).closedAt).toBeTruthy();
});
