import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  maintenanceCommand,
  type MaintenanceCommand,
} from "../../packages/contracts/maintenance";
import { api, db, type Client } from "./harness";
import { expectCommand } from "./approval-fixtures";
import { timeRequest } from "./time-fixtures";

const path = "/api/maintenance";
const org = "88000000-0000-4000-8000-00000000000a",
  other = "88000000-0000-4000-8000-00000000000b";
const worker = randomUUID(),
  foreignWorker = randomUUID(),
  account = randomUUID(),
  assetClass = randomUUID(),
  journal = randomUUID(),
  asset = randomUUID();
const assetCode = "FX-MAINT";
const users = {
  manager: ["PRODUCTION_MANAGER", org],
  peer: ["PRODUCTION_MANAGER", org],
  foreign: ["PRODUCTION_MANAGER", other],
  outsider: ["PURCHASE_REQUESTER", org],
  admin: ["PLATFORM_ADMIN", org],
  admin2: ["PLATFORM_ADMIN", org],
} as const;
const keys = Object.keys(users) as (keyof typeof users)[];
const actors = {} as Record<
  keyof typeof users,
  { client: Client; actor: string }
>;
const names = keys.map((k) => "api-maint-" + k);
let seeded = false;

beforeAll(async () => {
  const occupied = await db.query(
    `select 'organization' from organizations where id=any($1) or code in ('MTA','MTB')
       union all select 'worker' from employees where employee_no in ('MT-A','MT-B')
       union all select 'user' from "user" where username=any($2) or email=any($3)
       union all select 'actor' from app_users where issuer='local-password' and subject=any($2)
       union all select 'account' from finance_accounts where code='99880001'
       union all select 'class' from asset_classes where code='AC-MAINT'
       union all select 'asset' from fixed_assets where code=$4`,
    [
      [org, other],
      names,
      names.map((n) => n + "@password.example.invalid"),
      assetCode,
    ],
  );
  expect(occupied.rows, "설비 보전 시험 키가 이미 사용 중입니다.").toEqual([]);
  const tx = await db.connect();
  try {
    await tx.query("begin");
    await tx.query(
      "insert into organizations(id,code,name) values($1,'MTA','보전 검사 조직'),($2,'MTB','보전 타 조직')",
      [org, other],
    );
    await tx.query(
      `insert into employees(id,org_id,employee_no,name,hire_date)
      values($1,$2,'MT-A','검사 담당자','2026-01-01'),($3,$4,'MT-B','타 조직 담당자','2026-01-01')`,
      [worker, org, foreignWorker, other],
    );
    await tx.query(
      "insert into finance_accounts(id,code,name,type) values($1,'99880001','검사 자산 계정','ASSET')",
      [account],
    );
    await tx.query(
      `insert into asset_classes(id,code,name,months,asset_account,expense_account,accumulated_account)
     values($1,'AC-MAINT','검사 자산 분류',60,$2,$2,$2)`,
      [assetClass, account],
    );
    await tx.query(
      "insert into finance_journals(id,posting_date,description,lines) values($1,'2026-12-01','검사 자산 시드','[]')",
      [journal],
    );
    await tx.query(
      `insert into fixed_assets(id,code,name,class_id,acquired,available,cost,residual,months,acquisition_journal_id)
      values($1,$2,'검사 고정자산',$3,'2026-12-01','2026-12-01',100,0,60,$4)`,
      [asset, assetCode, assetClass, journal],
    );
    await tx.query("commit");
    seeded = true;
  } catch (e) {
    await tx.query("rollback");
    throw e;
  } finally {
    tx.release();
  }
  for (const [i, key] of keys.entries()) {
    const [role, orgId] = users[key];
    const username = names[i];
    const client = await api.createUser({
      username,
      orgId,
      role,
      dataScope: role === "PLATFORM_ADMIN" ? "ALL" : "ORG",
    });
    const { rows } = await db.query(
      "select id from app_users where issuer='local-password' and subject=$1",
      [username],
    );
    actors[key] = {
      client:
        process.env.AX_RECORD_SIDE === "rust"
          ? api.via("rust", client)
          : client,
      actor: rows[0].id,
    };
  }
});

afterAll(async () => {
  if (!seeded) return;
  const orgs = [org, other];
  await db.query(
    "delete from maintenance_logs where ticket_id in (select id from maintenance_tickets where org_id=any($1))",
    [orgs],
  );
  await db.query("delete from maintenance_tickets where org_id=any($1)", [
    orgs,
  ]);
  await db.query("delete from maintenance_plans where org_id=any($1)", [orgs]);
  await db.query("delete from maintenance_equipment where org_id=any($1)", [
    orgs,
  ]);
  await db.query("delete from fixed_assets where id=$1", [asset]);
  await db.query("delete from finance_journals where id=$1", [journal]);
  await db.query("delete from asset_classes where id=$1", [assetClass]);
  await db.query("delete from finance_accounts where id=$1", [account]);
  await db.query("delete from command_results where actor_id=any($1)", [
    Object.values(actors).map((a) => a.actor),
  ]);
  await api.cleanup();
  await db.query("delete from employees where id=any($1)", [
    [worker, foreignWorker],
  ]);
  await db.query("delete from organizations where id=any($1)", [orgs]);
});

const id = z.uuid();
const option = z.strictObject({ id, code: z.string(), name: z.string() });
const saved = z.strictObject({ id });
// TS 조회의 ticket에는 계약의 표시 필드 외에 조직과 연결된 예방보전 계획 ID가 있다.
const workspace = z.strictObject({
  orgId: id.nullable(),
  organizations: z.array(z.strictObject({ id, name: z.string() })),
  assets: z.array(option),
  assignees: z.array(option),
  equipment: z.array(
    option.extend({
      location: z.string(),
      assetId: id.nullable(),
      assetCode: z.string().nullable(),
    }),
  ),
  plans: z.array(
    z.strictObject({
      id,
      code: z.string(),
      equipmentId: id,
      title: z.string(),
      dueDate: z.iso.date(),
      intervalDays: z.int(),
      scheduled: z.boolean(),
    }),
  ),
  tickets: z.array(
    z.strictObject({
      id,
      orgId: id,
      code: z.string(),
      equipmentId: id,
      planId: id.nullable(),
      dueDate: z.iso.date().nullable(),
      source: z.enum(["PREVENTIVE", "CUSTOMER", "INTERNAL"]),
      requester: z.string(),
      title: z.string(),
      description: z.string(),
      status: z.enum(["OPEN", "ASSIGNED", "IN_PROGRESS", "CLOSED"]),
      assigneeId: id.nullable(),
      rowVersion: z.int().positive(),
    }),
  ),
  logs: z.array(
    z.strictObject({
      id,
      ticketId: id,
      event: z.enum(["schedule", "request", "assign", "start", "log", "close"]),
      note: z.string(),
      minutes: z.int(),
      createdAt: z.iso.datetime(),
    }),
  ),
});
const read = async (c: Client, orgId?: string) =>
  workspace.parse(
    await timeRequest(c, path + (orgId ? "?orgId=" + orgId : "")),
  );
const write = async (c: Client, body: unknown, race?: string) =>
  saved.parse(
    await timeRequest(
      c,
      path,
      body,
      race ? { "x-ax-test-race": race } : undefined,
    ),
  );

type Input = MaintenanceCommand extends infer T
  ? T extends MaintenanceCommand
    ? Omit<T, "requestId" | "orgId">
    : never
  : never;
const envelope = (body: Input) => ({
  ...body,
  orgId: org,
  requestId: randomUUID(),
});
const conflict = { status: 409, code: "MAINTENANCE_CONFLICT" };
const invalid = { status: 400, code: "INVALID_MAINTENANCE_INPUT" };
const denied = { status: 403, code: "FORBIDDEN" };

// 8개 동작 모두 배열, 중첩 배열과 default가 없다. optional은 equipment.assetId만 있고 문자열은 계약에 따라 trim한다.
async function replay(
  actor: typeof actors.manager,
  body: MaintenanceCommand,
  result: { id: string },
) {
  const parsed = maintenanceCommand.parse(body);
  expect(await write(actor.client, { ...parsed, ignored: true })).toEqual(
    result,
  );
  const changed =
    "ticketId" in parsed
      ? { ...parsed, rowVersion: parsed.rowVersion + 1 }
      : parsed.action === "schedule"
        ? { ...parsed, dueDate: "2026-12-02" }
        : { ...parsed, code: "DIFFERENT" };
  await expect(write(actor.client, changed)).rejects.toMatchObject({
    status: 409,
    code: "IDEMPOTENCY_KEY_REUSED",
    message: "같은 요청 ID의 내용이 다릅니다.",
  });
  const audit = await expectCommand(
    actor.actor,
    "maintenance." + parsed.action,
    parsed.requestId,
    parsed,
    result,
  );
  expect(audit.changed_fields).toEqual([parsed.action]);
}

it("출처와 형식을 인증보다 먼저 확인하고 조직과 입력 오류에 Zod 경로를 제공한다", async () => {
  const anonymous =
    process.env.AX_RECORD_SIDE === "rust" ? api.via("rust") : api.anonymous();
  await expect(
    timeRequest(
      anonymous,
      path,
      {},
      { origin: "https://other.example.invalid", "content-type": "text/plain" },
    ),
  ).rejects.toMatchObject({
    ...denied,
    message: "허용되지 않은 요청 출처입니다",
  });
  await expect(
    timeRequest(anonymous, path, {}, { "content-type": "text/plain" }),
  ).rejects.toMatchObject({
    status: 422,
    code: "VALIDATION",
    message: "JSON 요청이 필요합니다",
  });
  for (const body of [undefined, {}])
    await expect(timeRequest(anonymous, path, body)).rejects.toMatchObject({
      status: 401,
      code: "UNAUTHENTICATED",
    });
  const c = actors.manager.client;
  function expected(schema: z.ZodType, input: unknown) {
    const error = schema.safeParse(input).error!;
    return {
      status: 422,
      body: {
        code: "VALIDATION",
        message: "입력값을 확인하세요",
        details: error.flatten(),
        issues: error.issues.map(({ path, message }) => ({ path, message })),
      },
    };
  }
  await expect(read(c, "bad")).rejects.toMatchObject(
    expected(z.uuid().nullable(), "bad"),
  );
  for (const body of [
    { action: "bad" },
    {
      action: "equipment",
      orgId: org,
      requestId: randomUUID(),
      code: "MT",
      name: "보전",
      location: "창고",
      assetId: null,
    },
    {
      action: "log",
      orgId: org,
      requestId: randomUUID(),
      ticketId: "bad",
      rowVersion: 0,
      note: " ",
      minutes: 1441,
    },
  ])
    await expect(write(c, body)).rejects.toMatchObject(
      expected(maintenanceCommand, body),
    );
  await expect(read(c, org.toUpperCase())).rejects.toMatchObject(denied);
});
it("예방보전과 접수 작업의 상태 전이, 재전송, 실적과 다음 예정일을 검증한다", async () => {
  const { manager, peer, foreign, outsider } = actors;
  const c = manager.client;
  await expect(read(outsider.client, org)).rejects.toMatchObject(denied);
  await expect(read(foreign.client, org)).rejects.toMatchObject(denied);
  const submit = (body: Input) => write(c, envelope(body));
  const once = async (input: Input) => {
    const body = envelope(input);
    const result = await write(c, body);
    await replay(manager, body, result);
    return result;
  };
  const equipment = {
    action: "equipment",
    code: " EQ ",
    name: " 가상 설비 ",
    location: " 검사 구역 ",
  } as const;
  await expect(
    write(outsider.client, envelope(equipment)),
  ).rejects.toMatchObject(denied);
  await expect(submit({ ...equipment, assetId: asset })).rejects.toMatchObject(
    denied,
  );
  const { id: equipmentId } = await once(equipment);
  await expect(submit(equipment)).rejects.toMatchObject({
    ...conflict,
    message: "이미 등록한 설비 코드 또는 고정자산입니다.",
  });
  const customer = {
    action: "request",
    code: " SV-1 ",
    equipmentId,
    source: "CUSTOMER",
    requester: " 가상 고객 ",
    title: " 진동 ",
    description: " 출력축 진동 ",
  } as const;
  await expect(write(foreign.client, envelope(customer))).rejects.toMatchObject(
    denied,
  );
  await expect(
    write(foreign.client, { ...envelope(customer), orgId: other }),
  ).rejects.toMatchObject({
    ...invalid,
    message: "같은 조직에 등록된 설비를 선택하세요.",
  });
  const plan = {
    action: "plan",
    code: " MONTH ",
    equipmentId,
    title: " 윤활 점검 ",
    dueDate: "2026-12-01",
    intervalDays: 30,
  } as const;
  await expect(
    submit({ ...plan, dueDate: "9999-12-31" }),
  ).rejects.toMatchObject({
    ...invalid,
    message: "예방보전 예정일 범위를 확인하세요.",
  });
  const { id: planId } = await once(plan);
  await expect(submit(plan)).rejects.toMatchObject({
    ...conflict,
    message: "이미 등록한 예방보전 계획 코드입니다.",
  });
  const schedule = {
    action: "schedule",
    planId,
    dueDate: plan.dueDate,
  } as const;
  await expect(
    submit({ ...schedule, planId: randomUUID() }),
  ).rejects.toMatchObject(invalid);
  const pair = [manager, peer].map((actor) => ({
    actor,
    body: envelope(schedule),
  }));
  const responses = await Promise.allSettled(
    pair.map(({ actor, body }) =>
      write(actor.client, body, "maintenance-schedule"),
    ),
  );
  expect(responses.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(responses.find((r) => r.status === "rejected")).toMatchObject({
    reason: {
      ...conflict,
      message: "이미 작업을 생성한 예방보전 예정일입니다.",
    },
  });
  const winner = responses.find((r) => r.status === "fulfilled")!;
  const entry = pair[responses.indexOf(winner)];
  await replay(entry.actor, entry.body, winner.value);
  const ticketId = winner.value.id;
  const pending = await read(c, org);
  expect(pending.assignees).toEqual([
    { id: worker, code: "MT-A", name: "검사 담당자" },
  ]);
  expect(pending.tickets).toMatchObject([
    {
      id: ticketId,
      planId,
      code: "PM-MONTH-2026-12-01",
      status: "OPEN",
      rowVersion: 1,
    },
  ]);
  expect(pending.plans).toMatchObject([{ id: planId, scheduled: true }]);
  await expect(
    submit({ action: "start", ticketId, rowVersion: 1 }),
  ).rejects.toMatchObject({
    ...conflict,
    message: "담당자에게 배정된 작업을 시작할 수 있습니다.",
  });
  const assign = {
    action: "assign",
    ticketId,
    rowVersion: 1,
    assigneeId: worker,
  } as const;
  await expect(
    submit({ ...assign, assigneeId: foreignWorker }),
  ).rejects.toMatchObject(invalid);
  await once(assign);
  await expect(
    submit({ action: "start", ticketId, rowVersion: 1 }),
  ).rejects.toMatchObject({
    ...conflict,
    message: "작업 상태가 변경되었습니다. 다시 조회하세요.",
  });
  await expect(
    submit({
      action: "log",
      ticketId,
      rowVersion: 2,
      note: "실적",
      minutes: 1,
    }),
  ).rejects.toMatchObject({
    ...conflict,
    message: "진행 중인 작업을 선택하세요.",
  });
  await once({ action: "start", ticketId, rowVersion: 2 });
  await expect(submit({ ...assign, rowVersion: 3 })).rejects.toMatchObject({
    ...conflict,
    message: "접수 또는 배정 상태인 작업을 선택하세요.",
  });
  await expect(
    submit({ action: "close", ticketId, rowVersion: 3, note: "종료" }),
  ).rejects.toMatchObject({
    ...conflict,
    message: "작업 실적을 등록한 후 종료하세요.",
  });
  const work = envelope({
    action: "log",
    ticketId,
    rowVersion: 3,
    note: " 윤활 보충 ",
    minutes: 30,
  });
  const [first, retry] = await Promise.all([write(c, work), write(c, work)]);
  expect(first).toEqual(retry);
  await replay(manager, work, first);
  await once({
    action: "close",
    ticketId,
    rowVersion: 4,
    note: " 시험 운전 정상 ",
  });
  const closed = await read(c, org);
  expect(closed.tickets).toMatchObject([
    { id: ticketId, assigneeId: worker, status: "CLOSED", rowVersion: 5 },
  ]);
  expect(
    closed.logs.map(({ event, note, minutes }) => [event, note, minutes]),
  ).toEqual([
    ["close", "시험 운전 정상", 0],
    ["log", "윤활 보충", 30],
    ["start", "", 0],
    ["assign", "검사 담당자", 0],
    ["schedule", "", 0],
  ]);
  expect(closed.plans).toMatchObject([
    { id: planId, dueDate: "2026-12-31", scheduled: false },
  ]);
  await expect(submit(schedule)).rejects.toMatchObject({
    ...conflict,
    message: "예방보전 예정일이 변경되었습니다. 다시 조회하세요.",
  });
  await expect(submit({ ...customer, code: " pm-1 " })).rejects.toMatchObject({
    ...invalid,
    message: "서비스 접수 코드에는 PM- 접두사를 사용할 수 없습니다.",
  });
  const service = await once(customer);
  await expect(submit(customer)).rejects.toMatchObject({
    ...conflict,
    message: "이미 등록한 서비스 접수 코드입니다.",
  });
  const internal = await submit({
    ...customer,
    code: "SV-2",
    source: "INTERNAL",
  });
  // 조회 순서는 UUID 내림차순이다. 실제 발급 키의 재전송/감사를 검증한 뒤 이 세 작업과 로그의 조회 순서만 고정한다.
  const originals = [ticketId, service.id, internal.id];
  const ordered = originals.map(() => randomUUID()).sort();
  const moved = await db.query(
    `with moved as (
      update maintenance_tickets t set id=m.new_id
      from unnest($1::uuid[],$2::uuid[]) m(old_id,new_id)
      where t.org_id=$3 and t.id=m.old_id returning m.old_id,t.id
    ) update maintenance_logs l set ticket_id=m.id from moved m where l.ticket_id=m.old_id`,
    [originals, ordered, org],
  );
  expect(moved.rowCount).toBe(7);
  const snapshot = await read(c, org);
  expect(snapshot.tickets.map((row) => row.source)).toEqual([
    "INTERNAL",
    "CUSTOMER",
    "PREVENTIVE",
  ]);
  expect(snapshot.logs.map((log) => log.ticketId)).toEqual([
    ordered[2],
    ordered[1],
    ...Array(5).fill(ordered[0]),
  ]);
  expect((await read(foreign.client)).equipment).toEqual([]);
});

it("전사 관리자만 자산을 연결하고 타 조직에서 같은 자산을 재등록할 수 없다", async () => {
  const { admin, manager, foreign } = actors;
  const data = {
    action: "equipment",
    orgId: org,
    requestId: randomUUID(),
    code: "LINKED",
    name: "연결 설비",
    location: "공장",
    assetId: asset,
  } as const;
  expect((await read(manager.client, org)).assets).toEqual([]);
  expect((await read(admin.client, org)).assets).toContainEqual({
    id: asset,
    code: assetCode,
    name: "검사 고정자산",
  });
  await expect(
    write(admin.client, { ...data, assetId: randomUUID() }),
  ).rejects.toMatchObject({
    ...invalid,
    message: "등록된 고정자산을 선택하세요.",
  });
  const registered = await write(admin.client, data);
  await replay(admin, data, registered);
  await expect(
    write(admin.client, {
      ...data,
      orgId: other,
      code: "DUP-OTHER",
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject(conflict);
  expect((await read(manager.client, org)).equipment).toContainEqual({
    ...registered,
    code: data.code,
    name: data.name,
    location: data.location,
    assetId: asset,
    assetCode,
  });
  expect((await read(foreign.client, other)).equipment).toEqual([]);
  expect(
    (await read(admin.client, org)).assets.some((row) => row.id === asset),
  ).toBe(false);
});

it("조직 UUID 대소문자가 달라도 먼저 종료하면 같은 버전의 실적 추가를 거부한다", async () => {
  const { manager, admin, admin2 } = actors;
  const setup = (input: Input) => write(manager.client, envelope(input));
  const equipment = await setup({
    action: "equipment",
    code: "RACE-EQ",
    name: "종료 경합 검사 설비",
    location: "공장",
  });
  const { id: ticketId } = await setup({
    action: "request",
    equipmentId: equipment.id,
    code: "RACE-WORK",
    source: "INTERNAL",
    requester: "검사 담당자",
    title: "점검",
    description: "종료 후 실적 추가 방지",
  });
  await setup({
    action: "assign",
    ticketId,
    rowVersion: 1,
    assigneeId: worker,
  });
  await setup({ action: "start", ticketId, rowVersion: 2 });
  await setup({
    action: "log",
    ticketId,
    rowVersion: 3,
    note: "점검",
    minutes: 30,
  });
  const close = {
    ...envelope({ action: "close", ticketId, rowVersion: 4, note: "종료" }),
    orgId: org.toUpperCase(),
  };
  const late = envelope({
    action: "log",
    ticketId,
    rowVersion: 4,
    note: "늦은 실적",
    minutes: 15,
  });
  expect(close.orgId).not.toBe(late.orgId);

  // 작업 행을 잡아 종료의 쓰기를 대기시킨 뒤 실적 요청까지 대기 사슬에 들어오면 잠금을 푼다.
  // 조직 잠금이 분리되면 둘 다 이전 버전을 읽고 행 갱신에서만 기다리므로 이 검사가 실패한다.
  async function raceClose() {
    const lock = await db.connect();
    try {
      await lock.query("begin");
      const { rows } = await lock.query(
        "select pg_backend_pid() as pid, status, row_version from maintenance_tickets where id=$1 and org_id=$2 for update",
        [ticketId, org],
      );
      expect(rows).toMatchObject([{ status: "IN_PROGRESS", row_version: 4 }]);
      const waiting = (count: number) =>
        expect
          .poll(
            async () =>
              (
                await db.query(
                  `with recursive blocked(pid) as (
             select $1::int union select a.pid from pg_stat_activity a
             join blocked b on b.pid=any(pg_blocking_pids(a.pid))
           ) select (count(*)-1)::int as n from blocked`,
                  [rows[0].pid],
                )
              ).rows[0].n,
            { timeout: 5000 },
          )
          .toBeGreaterThanOrEqual(count);
      const first = write(admin.client, close, "maintenance-close-log");
      await waiting(1);
      const results = Promise.allSettled([
        first,
        write(admin2.client, late, "maintenance-close-log"),
      ]);
      await waiting(2);
      return results;
    } finally {
      await lock.query("rollback");
      lock.release();
    }
  }
  const [closed, rejected] = await raceClose();
  expect(closed).toEqual({ status: "fulfilled", value: { id: ticketId } });
  expect(rejected).toMatchObject({
    status: "rejected",
    reason: {
      ...conflict,
      message: "작업 상태가 변경되었습니다. 다시 조회하세요.",
    },
  });
  await expectCommand(
    admin.actor,
    "maintenance.close",
    close.requestId,
    maintenanceCommand.parse(close),
    { id: ticketId },
  );
  const ticket = await db.query(
    "select status,row_version from maintenance_tickets where id=$1",
    [ticketId],
  );
  expect(ticket.rows).toEqual([{ status: "CLOSED", row_version: 5 }]);
  const logs = await db.query(
    "select actor_id,event,note,minutes from maintenance_logs where ticket_id=$1 and event in ('log','close') order by event",
    [ticketId],
  );
  expect(logs.rows).toEqual([
    { actor_id: admin.actor, event: "close", note: "종료", minutes: 0 },
    { actor_id: manager.actor, event: "log", note: "점검", minutes: 30 },
  ]);
  const lateCommands = await db.query(
    "select result from command_results where actor_id=$1 and operation='maintenance.log' and idempotency_key=$2",
    [admin2.actor, late.requestId],
  );
  expect(lateCommands.rows).toEqual([]);
  const lateAudits = await db.query(
    "select outcome from audit_events where actor_id=$1 and action='maintenance.log'",
    [admin2.actor],
  );
  expect(lateAudits.rows).toEqual([{ outcome: "FAILED" }]);
});
