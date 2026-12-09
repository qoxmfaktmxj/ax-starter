import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { MaintenanceCommand } from "../../packages/contracts/maintenance";
import { assetClasses, fixedAssets } from "../../packages/server/assets/tables";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  financeAccounts,
  financeJournals,
} from "../../packages/server/finance/tables";
import {
  appUsers,
  commandResults,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  executeMaintenance,
  readMaintenance,
} from "../../packages/server/maintenance/service";
import {
  maintenanceEquipment,
  maintenanceLogs,
  maintenancePlans,
  maintenanceTickets,
} from "../../packages/server/maintenance/tables";

const org = randomUUID();
const other = randomUUID();
const manager = randomUUID();
const peer = randomUUID();
const foreign = randomUUID();
const outsider = randomUUID();
const admin = randomUUID();
const worker = randomUUID();
const foreignWorker = randomUUID();
const account = randomUUID();
const assetClass = randomUUID();
const journal = randomUUID();
const asset = randomUUID();
const assetCode = "FX-" + asset.slice(0, 8);
const actors = [manager, peer, foreign, outsider, admin];

beforeAll(async () => {
  await db.insert(organizations).values(
    [org, other].map((id) => ({
      id,
      code: id.slice(0, 18),
      name: "보전 검사 조직",
    })),
  );
  await db.insert(appUsers).values(
    actors.map((id) => ({
      id,
      issuer: "maintenance-test",
      subject: id,
      orgId: id === foreign ? other : org,
      roleCode:
        id === outsider
          ? "PURCHASE_REQUESTER"
          : id === admin
            ? "PLATFORM_ADMIN"
            : "PRODUCTION_MANAGER",
      dataScope: id === admin ? "ALL" : "ORG",
    })),
  );
  await db.insert(employees).values(
    [worker, foreignWorker].map((id, index) => ({
      id,
      orgId: index === 0 ? org : other,
      employeeNo: id.slice(0, 18),
      name: "검사 담당자",
      hireDate: "2026-01-01",
    })),
  );
  await db.insert(financeAccounts).values({
    id: account,
    code: account.slice(0, 8),
    name: "검사 자산 계정",
    type: "ASSET",
  });
  await db.insert(assetClasses).values({
    id: assetClass,
    code: "AC-" + asset.slice(0, 8),
    name: "검사 자산 분류",
    months: 60,
    assetAccount: account,
    expenseAccount: account,
    accumulatedAccount: account,
  });
  await db.insert(financeJournals).values({
    id: journal,
    postingDate: "2026-12-01",
    description: "검사 자산 시드",
    lines: [],
  });
  await db.insert(fixedAssets).values({
    id: asset,
    code: assetCode,
    name: "검사 고정자산",
    classId: assetClass,
    acquired: "2026-12-01",
    available: "2026-12-01",
    cost: "100",
    residual: "0",
    months: 60,
    acquisitionJournalId: journal,
  });
});

afterAll(async () => {
  const ticketIds = db
    .select({ id: maintenanceTickets.id })
    .from(maintenanceTickets)
    .where(eq(maintenanceTickets.orgId, org));
  await db
    .delete(maintenanceLogs)
    .where(inArray(maintenanceLogs.ticketId, ticketIds));
  await db.delete(maintenanceTickets).where(eq(maintenanceTickets.orgId, org));
  await db.delete(maintenancePlans).where(eq(maintenancePlans.orgId, org));
  await db
    .delete(maintenanceEquipment)
    .where(eq(maintenanceEquipment.orgId, org));
  await db.delete(fixedAssets).where(eq(fixedAssets.id, asset));
  await db.delete(financeJournals).where(eq(financeJournals.id, journal));
  await db.delete(assetClasses).where(eq(assetClasses.id, assetClass));
  await db.delete(financeAccounts).where(eq(financeAccounts.id, account));
  await db
    .delete(employees)
    .where(inArray(employees.id, [worker, foreignWorker]));
  await db
    .delete(commandResults)
    .where(inArray(commandResults.actorId, actors));
  await db.delete(appUsers).where(inArray(appUsers.id, actors));
  await db.delete(organizations).where(inArray(organizations.id, [org, other]));
});

type Input = MaintenanceCommand extends infer T
  ? T extends MaintenanceCommand
    ? Omit<T, "orgId" | "requestId">
    : never
  : never;

it("예방보전 중복 생성과 부당한 상태 전이를 막고 이력과 다음 일정을 기록한다", async () => {
  const ctx = await resolveActorContext(manager);
  const peerCtx = await resolveActorContext(peer);
  const foreignCtx = await resolveActorContext(foreign);
  const denied = await resolveActorContext(outsider);
  await expect(readMaintenance(denied, org)).rejects.toMatchObject({
    status: 403,
  });
  await expect(readMaintenance(foreignCtx, org)).rejects.toMatchObject({
    status: 403,
  });
  const envelope = (input: Input) => ({
    ...input,
    orgId: org,
    requestId: randomUUID(),
  });
  const submit = (input: Input) => executeMaintenance(ctx, envelope(input));
  const register = {
    action: "equipment" as const,
    code: "EQ",
    name: "가상 설비",
    location: "검사 구역",
  };
  await expect(
    submit({ ...register, assetId: randomUUID() }),
  ).rejects.toMatchObject({ status: 403 });
  const { id: equipmentId } = await submit(register);
  await expect(submit(register)).rejects.toMatchObject({ status: 409 });
  await expect(
    executeMaintenance(
      foreignCtx,
      envelope({
        action: "request",
        code: "OTHER",
        equipmentId,
        source: "CUSTOMER",
        requester: "고객",
        title: "검사",
        description: "소음",
      }),
    ),
  ).rejects.toMatchObject({ status: 403 });
  const { id: planId } = await submit({
    action: "plan",
    code: "MONTH",
    equipmentId,
    title: "윤활 점검",
    dueDate: "2026-12-01",
    intervalDays: 30,
  });
  const schedule = {
    action: "schedule" as const,
    planId,
    dueDate: "2026-12-01",
  };
  const scheduled = await Promise.allSettled([
    submit(schedule),
    executeMaintenance(peerCtx, envelope(schedule)),
  ]);
  expect(
    scheduled.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  expect(
    scheduled.find((result) => result.status === "rejected"),
  ).toMatchObject({ reason: { status: 409 } });
  const ticketId = scheduled.find((result) => result.status === "fulfilled")!
    .value.id;
  await expect(
    submit({ action: "start", ticketId, rowVersion: 1 }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    submit({
      action: "assign",
      ticketId,
      rowVersion: 1,
      assigneeId: foreignWorker,
    }),
  ).rejects.toMatchObject({ status: 400 });
  await submit({
    action: "assign",
    ticketId,
    rowVersion: 1,
    assigneeId: worker,
  });
  await expect(
    submit({ action: "start", ticketId, rowVersion: 1 }),
  ).rejects.toMatchObject({ status: 409 });
  await submit({ action: "start", ticketId, rowVersion: 2 });
  await expect(
    submit({ action: "close", ticketId, rowVersion: 3, note: "완료" }),
  ).rejects.toMatchObject({ status: 409 });
  const work = envelope({
    action: "log",
    ticketId,
    rowVersion: 3,
    note: "윤활 보충",
    minutes: 30,
  });
  const [first, retry] = await Promise.all([
    executeMaintenance(ctx, work),
    executeMaintenance(ctx, work),
  ]);
  expect(first).toEqual(retry);
  await submit({
    action: "close",
    ticketId,
    rowVersion: 4,
    note: "시험 운전 정상",
  });
  let snapshot = await readMaintenance(ctx, org);
  expect(snapshot.tickets).toMatchObject([
    { id: ticketId, assigneeId: worker, status: "CLOSED" },
  ]);
  expect(snapshot.logs.map((log) => log.event)).toEqual([
    "close",
    "log",
    "start",
    "assign",
    "schedule",
  ]);
  expect(snapshot.plans).toMatchObject([
    { id: planId, dueDate: "2026-12-31", scheduled: false },
  ]);
  await expect(submit(schedule)).rejects.toMatchObject({ status: 409 });

  const customer = {
    action: "request" as const,
    code: "SV-1",
    equipmentId,
    source: "CUSTOMER" as const,
    requester: "가상 고객",
    title: "진동",
    description: "출력축 진동",
  };
  await submit(customer);
  await expect(submit(customer)).rejects.toMatchObject({ status: 409 });
  await submit({ ...customer, source: "INTERNAL", code: "SV-2" });
  snapshot = await readMaintenance(ctx, org);
  expect(snapshot.tickets.map((row) => row.source)).toEqual(
    expect.arrayContaining(["CUSTOMER", "INTERNAL", "PREVENTIVE"]),
  );
  expect((await readMaintenance(foreignCtx, null)).equipment).toEqual([]);
});

it("전체 조직 권한만 자산 연결을 등록하며 회사 내 자산 이중 연결을 막는다", async () => {
  const ctx = await resolveActorContext(admin);
  const local = await resolveActorContext(manager);
  const foreignCtx = await resolveActorContext(foreign);
  const data = {
    action: "equipment",
    orgId: org,
    code: "LINKED",
    name: "연결 설비",
    location: "공장",
    assetId: asset,
  };
  expect((await readMaintenance(local, org)).assets).toEqual([]);
  expect((await readMaintenance(ctx, org)).assets).toContainEqual({
    id: asset,
    code: assetCode,
    name: "검사 고정자산",
  });
  const registered = await executeMaintenance(ctx, {
    ...data,
    requestId: randomUUID(),
  });
  await expect(
    executeMaintenance(ctx, {
      ...data,
      code: "DUP-OTHER",
      orgId: other,
      requestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ status: 409 });
  expect((await readMaintenance(local, org)).equipment).toContainEqual({
    ...registered,
    code: data.code,
    name: data.name,
    location: data.location,
    assetId: asset,
    assetCode,
  });
  expect((await readMaintenance(foreignCtx, other)).equipment).toEqual([]);
  expect(
    (await readMaintenance(ctx, org)).assets.some((row) => row.id === asset),
  ).toBe(false);
});
