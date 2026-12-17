import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  leavePromotionCommand,
  leavePromotionUsage,
  type LeaveExpiryBasisList,
  type LeavePromotionWorkspace,
} from "../../packages/contracts/leave-promotion";
import { shiftDay } from "../../packages/core/day-work";
import { businessDate } from "../../packages/core/time-zone";
import { api, type Client, db, RawBody } from "./harness";
import {
  assertLeaveKeysFree,
  expectLeaveCommand,
  leaveRequest,
  leaveUser,
} from "./leave-fixtures";

const root = "/api/leave/promotion";
const orgA = "55000000-0000-4000-8000-000000000001";
const orgB = "55000000-0000-4000-8000-000000000002";
const policyId = "55000000-0000-4000-8000-000000000003";
const staff = {
  hr: "55000000-0000-4000-8000-000000000004",
  managerA: "55000000-0000-4000-8000-000000000005",
  managerB: "55000000-0000-4000-8000-000000000006",
  member: "55000000-0000-4000-8000-000000000007",
  outsider: "55000000-0000-4000-8000-000000000008",
};
const lots = {
  current: "55000000-0000-4000-8000-000000000009",
  foreign: "55000000-0000-4000-8000-000000000010",
  expired: "55000000-0000-4000-8000-000000000011",
  hrOwn: "55000000-0000-4000-8000-000000000012",
  pending: "55000000-0000-4000-8000-000000000013",
};
const lotIds: string[] = [];
const createdStaff: string[] = [];
let createdOrgs = false;
let createdPolicy = false;
const employeeNo = (id: string) => "PROM" + id.slice(-2);
const username = (key: string) => "api-prom-" + key.toLowerCase();
const users = {} as Record<
  keyof typeof staff,
  Awaited<ReturnType<typeof leaveUser>>
>;
let today: string;
const date = (offset: number) => shiftDay(today, offset);
const days = (start: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({
    date: date(start + i),
    minutes: 480,
  }));
beforeAll(async () => {
  await assertLeaveKeysFree({
    orgs: [orgA, orgB],
    employees: Object.values(staff),
    employeeNos: Object.values(staff).map(employeeNo),
    usernames: Object.keys(staff).map(username),
    policyId,
    policyCode: "APIPROM",
    entitlements: Object.values(lots),
  });
  today = businessDate((await db.query("select now() as at")).rows[0].at);
  await db.query(
    "insert into organizations (id,code,name) values ($1,'APIPROMA','촉진 검사 조직'),($2,'APIPROMB','다른 조직')",
    [orgA, orgB],
  );
  createdOrgs = true;
  for (const [key, org, role] of [
    ["hr", orgA, "HR_ADMIN"],
    ["managerA", orgA, "ORG_MANAGER"],
    ["managerB", orgB, "ORG_MANAGER"],
    ["member", orgA, "PURCHASE_REQUESTER"],
    ["outsider", orgB, "PURCHASE_REQUESTER"],
  ] as const) {
    await db.query(
      "insert into employees (id,org_id,employee_no,name,hire_date) values ($1,$2,$3,'촉진 검사 사원',$4)",
      [staff[key], org, employeeNo(staff[key]), date(-1500)],
    );
    createdStaff.push(staff[key]);
    users[key] = await leaveUser(username(key), role, org, staff[key]);
  }
  await db.query(
    "insert into leave_policies (id,code,year,name,unit) values ($1,'APIPROM',$2,'합성 촉진 연차',30)",
    [policyId, Number(today.slice(0, 4))],
  );
  createdPolicy = true;
  // 179일 뒤 만료되는 권리는 6개월 전부터 10일인 1차 기간 안에 있다.
  for (const [id, employee, org, expiry, kind] of [
    [lots.current, staff.member, orgA, 179, "FULL_TIME"],
    [lots.hrOwn, staff.hr, orgA, 179, "FULL_TIME"],
    [lots.foreign, staff.outsider, orgB, 45, "FULL_TIME"],
    [lots.expired, staff.member, orgA, -190, "FULL_TIME"],
    [lots.pending, staff.outsider, orgB, -330, "PART_TIME"],
  ] as const) {
    const snapshot = {
      input: {
        schedule:
          kind === "FULL_TIME"
            ? { kind, standardDailyMinutes: 480 }
            : {
                kind,
                scheduledMinutes4Weeks: 4800,
                referenceMinutes4Weeks: 9600,
              },
      },
    };
    const review = await db.query(
      "insert into leave_accrual_reviews (employee_id,org_id,policy_id,version,snapshot,reviewed_by) values ($1,$2,$3,$4,$5,$6) returning id",
      [employee, org, policyId, "0".repeat(64), snapshot, users.hr.actorId],
    );
    await db.query(
      `insert into leave_statutory_entitlements
       (id,employee_id,org_id,review_id,policy_code,kind,period_start,period_end,valid_from,valid_through,minutes,posted_by)
       values ($1,$2,$3,$4,'APIPROM','ANNUAL',$5,$6,$7,$8,7200,$9)`,
      [
        id,
        employee,
        org,
        review.rows[0].id,
        date(expiry - 729),
        date(expiry - 365),
        date(expiry - 364),
        date(expiry),
        users.hr.actorId,
      ],
    );
    lotIds.push(id);
  }
  for (const [id, key, org, day, status] of [
    [lots.expired, "member", orgA, -220, "APPROVED"],
    [lots.pending, "outsider", orgB, -360, "PENDING"],
  ] as const) {
    const request = await db.query(
      `insert into leave_requests
       (policy_id,employee_id,org_id,actor_id,leave_date,start,"end",minutes,segments,reason,status)
       values ($1,$2,$3,$4,$5,'09:00','18:00',480,'[{"start":540,"end":1080}]','합성 사용',$6) returning id`,
      [policyId, staff[key], org, users[key].actorId, date(day), status],
    );
    await db.query(
      "insert into leave_statutory_allocations (entitlement_id,request_id,minutes) values ($1,$2,480)",
      [id, request.rows[0].id],
    );
  }
});

afterAll(async () => {
  if (!createdOrgs) return;
  await db.query(
    "delete from leave_promotion_reads where notice_id in (select id from leave_promotion_notices where entitlement_id=any($1))",
    [lotIds],
  );
  await db.query(
    "delete from leave_promotion_plans where entitlement_id=any($1)",
    [lotIds],
  );
  await db.query(
    "delete from leave_promotion_notices where entitlement_id=any($1)",
    [lotIds],
  );
  await db.query(
    "delete from leave_promotion_cases where entitlement_id=any($1)",
    [lotIds],
  );
  await db.query(
    "delete from leave_statutory_allocations where entitlement_id=any($1)",
    [lotIds],
  );
  await db.query("delete from leave_statutory_entitlements where id=any($1)", [
    lotIds,
  ]);
  if (createdPolicy) {
    await db.query("delete from leave_accrual_reviews where policy_id=$1", [
      policyId,
    ]);
    await db.query("delete from leave_requests where policy_id=$1", [policyId]);
    await db.query("delete from leave_policies where id=$1", [policyId]);
  }
  await db.query("delete from command_results where actor_id=any($1)", [
    Object.values(users).map((user) => user.actorId),
  ]);
  await api.cleanup();
  await db.query("delete from employees where id=any($1)", [createdStaff]);
  await db.query("delete from organizations where id=any($1)", [[orgA, orgB]]);
});

async function read(client: Client, query = "") {
  const raw = await leaveRequest(client, root + query);
  z.strictObject({
    today: z.literal(today),
    canManage: z.boolean(),
    canSelf: z.boolean(),
    view: z.enum(["self", "manage"]),
    lots: z.array(
      z.object({
        entitlementId: z.uuid(),
        rowVersion: z.number().int(),
        remainingMinutes: z.number(),
        notices: z.array(
          z.object({
            id: z.uuid(),
            issuedAt: z.iso.datetime(),
            designations: z.array(leavePromotionUsage),
          }),
        ),
        plan: z
          .object({
            entries: z.array(leavePromotionUsage),
            submittedAt: z.iso.datetime(),
          })
          .nullable(),
      }),
    ),
  }).parse(raw);
  return raw as LeavePromotionWorkspace;
}
async function expiry(client: Client, query: string) {
  const raw = await leaveRequest(client, root + "/expiry?" + query);
  z.strictObject({
    today: z.literal(today),
    from: z.iso.date(),
    to: z.iso.date(),
    items: z.array(
      z.object({
        entitlementId: z.uuid(),
        employeeId: z.uuid(),
        payoutRequired: z.boolean().nullable(),
      }),
    ),
  }).parse(raw);
  return (raw as LeaveExpiryBasisList).items;
}
async function change(client: Client, body: unknown) {
  return z
    .strictObject({
      id: z.uuid(),
      rowVersion: z.number().int().positive().optional(),
      readAt: z.iso.datetime().optional(),
    })
    .parse(await leaveRequest(client, root, body));
}
async function sendAndReplay(user: typeof users.hr, body: unknown) {
  const parsed = leavePromotionCommand.parse(body);
  const result = await change(user.client, body);
  await expect(change(user.client, parsed)).resolves.toEqual(result);
  await expectLeaveCommand(
    user.actorId,
    "leave.promotion." + parsed.action,
    parsed,
    result,
  );
  return result;
}
const issue = (entitlementId: string) => ({
  action: "issueFirst",
  requestId: randomUUID(),
  entitlementId,
});
const invalid = { status: 422, code: "VALIDATION" };
const denied = { status: 403, code: "FORBIDDEN" };
const missing = { status: 404, code: "NOT_FOUND" };
const conflict = { status: 409, code: "LEAVE_PROMOTION_CONFLICT" };
const stale = { status: 409, code: "VERSION_CONFLICT" };
const reused = { status: 409, code: "IDEMPOTENCY_KEY_REUSED" };

it("인증 전 출처와 콘텐츠 형식을 검사하고 업무 권한보다 입력 검증 오류를 먼저 반환한다", async () => {
  const anonymous = api.anonymous();
  await expect(
    leaveRequest(
      anonymous,
      root,
      {},
      { origin: "https://invalid.example", "content-type": "text/plain" },
    ),
  ).rejects.toMatchObject({
    ...denied,
    message: "허용되지 않은 요청 출처입니다",
  });
  await expect(
    leaveRequest(anonymous, root, {}, { "content-type": "text/plain" }),
  ).rejects.toMatchObject({ ...invalid, message: "JSON 요청이 필요합니다" });
  await expect(change(anonymous, {})).rejects.toMatchObject({ status: 401 });
  const member = users.member.client;
  await expect(read(member, "?view=manage&stage=bad")).rejects.toMatchObject({
    ...invalid,
    message: "사용촉진 조회 조건을 확인하세요.",
  });
  await expect(
    expiry(member, "from=" + today + "&to=" + date(-1)),
  ).rejects.toMatchObject({
    ...invalid,
    message: "미사용 연차 조회 기간을 확인하세요.",
  });
  await expect(change(member, new RawBody("{"))).rejects.toMatchObject({
    ...invalid,
    message: "사용촉진 입력 내용을 확인하세요.",
  });
  await expect(
    change(member, { ...issue(lots.current), outsideReason: null }),
  ).rejects.toMatchObject(invalid);
  await expect(change(member, issue(randomUUID()))).rejects.toMatchObject(
    denied,
  );
  await expect(
    change(users.hr.client, issue(randomUUID())),
  ).rejects.toMatchObject(missing);
});

// 네 명령에는 default와 중첩 배열이 없다. 발송 사유만 optional이며 trim된다.
// 계획과 지정은 저장 시 날짜순으로 정렬하되 요청 해시는 입력 순서를 보존한다.
it("1차 촉구, 확인, 계획, 2차 지정의 조직 권한, 기한, 버전과 재전송을 검증한다", async () => {
  const {
    hr: { client: hr },
    managerA: { client: manager },
    managerB: { client: other },
    member: { client: member },
    outsider: { client: outsider },
  } = users;
  const first = issue(lots.current);
  await expect(change(member, first)).rejects.toMatchObject(denied);
  await expect(change(other, first)).rejects.toMatchObject(missing);
  await expect(change(hr, issue(lots.hrOwn))).rejects.toMatchObject(denied);
  await expect(change(hr, issue(lots.expired))).rejects.toMatchObject(conflict);
  await expect(read(member, "?view=manage")).rejects.toMatchObject(denied);
  const due = (await read(hr, "?view=manage")).lots.filter((row) =>
    lotIds.includes(row.entitlementId),
  );
  expect(due.map((row) => [row.entitlementId, row.nextAction])).toEqual([
    [lots.foreign, "FIRST_LATE"],
    [lots.current, "FIRST_DUE"],
  ]);
  const issued = await sendAndReplay(users.managerA, first);
  expect(issued).toEqual({ id: expect.any(String), rowVersion: 1 });
  await expect(
    change(manager, { ...first, outsideReason: "변경" }),
  ).rejects.toMatchObject(reused);
  await expect(change(hr, issue(lots.current))).rejects.toMatchObject(conflict);
  await db.query("update employees set org_id=$1 where id=$2", [
    orgB,
    staff.member,
  ]);
  try {
    await expect(change(manager, first)).rejects.toMatchObject(missing);
  } finally {
    await db.query("update employees set org_id=$1 where id=$2", [
      orgA,
      staff.member,
    ]);
  }
  const own = await read(member);
  expect(own.lots.map((row) => row.entitlementId)).toEqual([
    lots.current,
    lots.expired,
  ]);
  expect(own.lots[0]).toMatchObject({
    rowVersion: 1,
    remainingMinutes: 7200,
    status: "IN_PROGRESS",
    nextAction: "AWAIT_PLAN",
    dueOn: date(10),
    notices: [
      {
        id: issued.id,
        step: "FIRST",
        issuedOn: today,
        planDueOn: date(10),
        remainingMinutes: 7200,
        inWindow: true,
        readAt: null,
      },
    ],
  });
  expect((await read(outsider)).lots.map((row) => row.entitlementId)).toEqual([
    lots.foreign,
    lots.pending,
  ]);
  expect(
    (await read(manager, "?view=manage")).lots.map((row) => row.entitlementId),
  ).toEqual([lots.current, lots.hrOwn]);
  const acknowledge = {
    action: "acknowledge",
    requestId: randomUUID(),
    noticeId: issued.id,
  };
  await expect(change(outsider, acknowledge)).rejects.toMatchObject(missing);
  const receipt = await sendAndReplay(users.member, acknowledge);
  expect(receipt).toEqual({ id: issued.id, readAt: expect.any(String) });
  await expect(
    change(member, { ...acknowledge, requestId: randomUUID() }),
  ).resolves.toEqual(receipt);
  const plan = {
    action: "submitPlan",
    requestId: randomUUID(),
    entitlementId: lots.current,
    rowVersion: 1,
    entries: days(5, 2).reverse(),
  };
  await expect(
    change(member, { ...plan, rowVersion: 2 }),
  ).rejects.toMatchObject(stale);
  await expect(change(hr, plan)).rejects.toMatchObject(missing);
  await expect(
    change(member, { ...plan, entries: days(180, 1) }),
  ).rejects.toMatchObject(invalid);
  await expect(
    change(member, { ...plan, entries: [plan.entries[0], plan.entries[0]] }),
  ).rejects.toMatchObject(invalid);
  await expect(sendAndReplay(users.member, plan)).resolves.toEqual({
    id: lots.current,
    rowVersion: 2,
  });
  await expect(
    change(member, { ...plan, entries: days(5, 2) }),
  ).rejects.toMatchObject(reused);
  const second = {
    action: "issueSecond",
    requestId: randomUUID(),
    entitlementId: lots.current,
    rowVersion: 2,
    designations: days(20, 13).reverse(),
  };
  await expect(change(hr, { ...second, rowVersion: 1 })).rejects.toMatchObject(
    stale,
  );
  await expect(
    change(hr, { ...second, designations: days(20, 1) }),
  ).rejects.toMatchObject(invalid);
  await expect(
    change(hr, { ...second, outsideReason: null }),
  ).rejects.toMatchObject(invalid);
  await expect(sendAndReplay(users.hr, second)).resolves.toEqual({
    id: lots.current,
    rowVersion: 3,
  });
  await expect(
    change(hr, { ...second, designations: days(20, 13) }),
  ).rejects.toMatchObject(reused);
  await expect(
    change(member, { ...plan, requestId: randomUUID(), rowVersion: 3 }),
  ).rejects.toMatchObject(conflict);
  const done = (await read(hr, "?view=manage&stage=all")).lots.find(
    (row) => row.entitlementId === lots.current,
  )!;
  expect(done).toMatchObject({
    status: "MET",
    nextAction: "COMPLETE",
    rowVersion: 3,
    plan: {
      minutes: 960,
      remainingMinutes: 7200,
      submittedOn: today,
      onTime: true,
      entries: days(5, 2),
    },
    notices: [
      { readAt: receipt.readAt },
      {
        step: "SECOND",
        windowStart: today,
        requiredMinutes: 6240,
        inWindow: true,
        designations: days(20, 13),
      },
    ],
  });
  await expect(
    change(member, { ...acknowledge, noticeId: done.notices[1].id }),
  ).rejects.toMatchObject(reused);
  expect(
    (
      await db.query(
        "select actor_id from audit_events where actor_id=$1 and action='leave.promotion.issueFirst' and outcome='DENIED'",
        [users.managerA.actorId],
      )
    ).rows,
  ).toEqual([{ actor_id: users.managerA.actorId }]);
});

it("기한이 지난 1차와 2차는 발송 사유를 요구하고 지연 상태를 유지한다", async () => {
  const hr = users.hr.client;
  const member = users.outsider.client;
  const first = issue(lots.foreign);
  await expect(change(hr, first)).rejects.toMatchObject({
    ...invalid,
    message: "법정 1차 촉구 기간 밖입니다. 발송 사유를 입력하세요.",
  });
  await sendAndReplay(users.hr, {
    ...first,
    outsideReason: "  합성 지연 발송  ",
  });
  const plan = {
    action: "submitPlan",
    requestId: randomUUID(),
    entitlementId: lots.foreign,
    rowVersion: 1,
    entries: days(1, 2),
  };
  await change(member, plan);
  expect((await read(member)).lots[0]).toMatchObject({
    nextAction: "SECOND_LATE",
    status: "NOT_MET",
    notices: [
      {
        inWindow: false,
        outsideReason: "합성 지연 발송",
        readAt: expect.any(String),
      },
    ],
  });
  const second = {
    action: "issueSecond",
    requestId: randomUUID(),
    entitlementId: lots.foreign,
    rowVersion: 2,
    designations: days(5, 13),
  };
  await expect(change(hr, second)).rejects.toMatchObject({
    ...invalid,
    message: "법정 2차 지정 기간 밖입니다. 발송 사유를 입력하세요.",
  });
  await sendAndReplay(users.hr, {
    ...second,
    outsideReason: "  합성 지연 지정  ",
  });
  await expect(change(hr, second)).rejects.toMatchObject(reused);
  expect((await read(member)).lots[0]).toMatchObject({
    nextAction: "COMPLETE",
    status: "NOT_MET",
    notices: [
      { step: "FIRST" },
      { step: "SECOND", inWindow: false, outsideReason: "합성 지연 지정" },
    ],
  });
});

it("만료 기준일, 승인과 미결 분, 조직 및 본인 범위에 따라 보상 근거를 구분한다", async () => {
  const range = "from=" + date(-330) + "&to=" + date(179);
  const hr = await expiry(users.hr.client, range);
  expect(hr.filter((row) => lotIds.includes(row.entitlementId))).toMatchObject([
    {
      entitlementId: lots.pending,
      employeeId: staff.outsider,
      usedMinutes: 0,
      pendingMinutes: 480,
      unusedMinutes: 6720,
      dailyMinutes: null,
      dailyMinutesSource: "PART_TIME_HOURS",
      unusedDays: null,
      payoutRequired: null,
    },
    {
      entitlementId: lots.expired,
      employeeId: staff.member,
      validThrough: date(-190),
      usedMinutes: 480,
      pendingMinutes: 0,
      unusedMinutes: 6720,
      dailyMinutes: 480,
      dailyMinutesSource: "ACCRUAL_REVIEW",
      unusedDays: 14,
      payoutRequired: true,
      promotion: { status: "NOT_MET", firstIssuedOn: null },
    },
  ]);
  const manager = users.managerA.client;
  const member = users.member.client;
  await expect(
    expiry(manager, range + "&employeeId=" + staff.outsider),
  ).resolves.toEqual([]);
  await expect(expiry(manager, range)).resolves.toMatchObject([
    { entitlementId: lots.expired },
  ]);
  await expect(
    expiry(member, range + "&view=self&employeeId=" + staff.outsider),
  ).resolves.toMatchObject([{ entitlementId: lots.expired }]);
  await expect(expiry(member, range + "&view=manage")).rejects.toMatchObject(
    denied,
  );
});
