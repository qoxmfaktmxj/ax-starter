import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect } from "vitest";
import { z } from "zod";
import { planFields, type WorkSheet } from "../../packages/contracts/day-work";
import {
  leaveStatuses,
  type LeaveOverview,
} from "../../packages/contracts/leave";
import { api, type Client, db, expectUpstream } from "./harness";

const WORK = "/api/attendance/work";
const LEAVE = "/api/leave";
const saved = z.strictObject({ id: z.uuid() });

// 계정과 사원 ID는 별개다. 응답에 나오는 사번과 정책 코드는 양쪽 실행에서 고정한다.
export function timeFixture(
  code: string,
  roles: { manager: string; staff: string },
) {
  const org = randomUUID(),
    other = randomUUID();
  const staff = randomUUID(),
    boss = randomUUID(),
    outside = randomUUID();
  const people = [boss, staff, outside];
  const clients = {} as Record<"manager" | "staff" | "outside", Client>;
  const actors = {} as Record<keyof typeof clients, string>;
  const no = code + "B",
    bossNo = code + "A";
  beforeAll(async () => {
    await db.query(
      "insert into organizations (id, code, name) values ($1,$2,'근무 검증 조직'), ($3,$4,'다른 조직')",
      [org, code + "A", other, code + "B"],
    );
    for (const [key, id, employeeNo, orgId, role] of [
      ["manager", boss, bossNo, org, roles.manager],
      ["staff", staff, no, org, roles.staff],
      ["outside", outside, code + "C", other, "ORG_MANAGER"],
    ] as const) {
      await db.query(
        "insert into employees (id,employee_no,name,org_id,hire_date) values ($1,$2,'가상 사원',$3,'2020-01-01')",
        [id, employeeNo, orgId],
      );
      const username = "api-" + employeeNo.toLowerCase();
      clients[key] = await api.createUser({
        username,
        role,
        orgId,
        employeeId: id,
        dataScope:
          role === "HR_ADMIN" ? "ALL" : role === "ORG_MANAGER" ? "ORG" : "SELF",
      });
      actors[key] = (
        await db.query(
          "select id from app_users where issuer='local-password' and subject=$1",
          [username],
        )
      ).rows[0].id;
    }
  });
  afterAll(async () => {
    await db.query("delete from leave_requests where employee_id=any($1)", [
      people,
    ]);
    await db.query("delete from leave_carryovers where employee_id=any($1)", [
      people,
    ]);
    await db.query("delete from leave_grants where employee_id=any($1)", [
      people,
    ]);
    await db.query(
      `delete from leave_policies where code=$1 and id in (
         select (result->>'id')::uuid from command_results
         where actor_id=$2 and operation='leave.change')`,
      [code, actors.manager],
    );
    await db.query("delete from attendance_punches where employee_id=any($1)", [
      people,
    ]);
    await db.query("delete from punch_corrections where employee_id=any($1)", [
      people,
    ]);
    await db.query("delete from day_work_closures where employee_id=any($1)", [
      people,
    ]);
    await db.query("delete from day_work_plans where employee_id=any($1)", [
      people,
    ]);
    await db.query("delete from command_results where actor_id=any($1)", [
      Object.values(actors),
    ]);
    await api.cleanup();
    await db.query("delete from employees where id=any($1)", [people]);
    await db.query("delete from organizations where id=any($1)", [
      [org, other],
    ]);
  });
  async function punch(
    key: "manager" | "staff",
    rows: [string, string, "IN" | "BREAK" | "RESUME" | "OUT"][],
  ) {
    for (const [day, time, kind] of rows)
      await db.query(
        "insert into attendance_punches (request_id,employee_id,org_id,actor_id,kind,at) values ($1,$2,$3,$4,$5,$6)",
        [
          randomUUID(),
          key === "manager" ? boss : staff,
          org,
          actors[key],
          kind,
          day + "T" + time + ":00+09:00",
        ],
      );
  }
  return { org, staff, clients, actors, no, bossNo, punch };
}

export async function timeRequest(
  client: Client,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  const direct =
    process.env.AX_RECORD_SIDE === "rust" &&
    [WORK, LEAVE].includes(path.split("?")[0]);
  const res = await (direct ? api.via("rust", client) : client).request(
    body === undefined ? "GET" : "POST",
    path,
    body,
    headers,
  );
  expectUpstream(res, path);
  if (res.status !== 200) {
    const problem = z
      .object({
        code: z.string(),
        message: z.string(),
        correlationId: z.uuid(),
      })
      .parse(res.body);
    throw Object.assign(new Error(problem.message), problem, {
      status: res.status,
      body: res.body,
    });
  }
  return res.body;
}

export async function changeWork(
  client: Client,
  body: unknown,
  headers?: Record<string, string>,
) {
  return z
    .strictObject({ ok: z.literal(true) })
    .parse(await timeRequest(client, WORK, body, headers));
}
export async function changeLeave(
  client: Client,
  body: unknown,
  headers?: Record<string, string>,
) {
  return saved.parse(await timeRequest(client, LEAVE, body, headers));
}
const day = z.looseObject({
  date: z.iso.date(),
  plan: planFields.nullable(),
  status: z.string(),
  events: z.array(z.object({ corrected: z.boolean() })),
  planned: z.number(),
  workedMs: z.number(),
});
const totals = z.looseObject({
  planned: z.number(),
  worked: z.number(),
  issues: z.number(),
});
const sheet = z.strictObject({
  employeeNo: z.string(),
  name: z.string(),
  date: z.iso.date(),
  today: z.iso.date(),
  week: z.array(day),
  month: z.array(day),
  weekly: totals,
  monthly: totals,
  plans: z.array(planFields),
  corrections: z.array(z.object({ id: z.uuid() })),
  closedAt: z.iso.datetime().nullable(),
  version: z.string().regex(/^[a-f0-9]{64}$/),
  canClose: z.boolean(),
  self: z.boolean(),
});
export async function readWork(
  client: Client,
  employeeNo: string | null,
  date: string,
) {
  const query = new URLSearchParams({
    date,
    ...(employeeNo === null ? {} : { employeeNo }),
  });
  const raw = (await timeRequest(client, WORK + "?" + query)) as WorkSheet;
  sheet.parse(raw);
  // 마감 전에는 실제 응답의 키 순서로 해시한다. 마감 후에는 저장 당시 버전을 유지한다.
  if (!raw.closedAt)
    expect(raw.version).toBe(
      createHash("sha256").update(JSON.stringify(raw.month)).digest("hex"),
    );
  return raw;
}
const overview = z.strictObject({
  year: z.number(),
  today: z.iso.date(),
  canManage: z.boolean(),
  canRequest: z.boolean(),
  canCreatePolicy: z.boolean(),
  policies: z.array(z.object({ id: z.uuid() })),
  balances: z.array(z.object({ policyId: z.uuid(), available: z.number() })),
  carryOptions: z.array(z.object({})),
  carryHistory: z.array(z.object({ id: z.uuid() })),
  entries: z.array(z.object({ id: z.uuid(), status: z.enum(leaveStatuses) })),
  employees: z.array(z.object({ id: z.uuid() })),
});
export async function getLeaveOverview(client: Client, year: number) {
  const raw = await timeRequest(client, LEAVE + "?year=" + year);
  overview.parse(raw);
  return raw as LeaveOverview;
}
