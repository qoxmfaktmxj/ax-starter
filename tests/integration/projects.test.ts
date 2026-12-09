import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
} from "../../packages/server/db/schema";
import {
  applyProjectCommand,
  projectsWorkspace,
} from "../../packages/server/projects/service";
import {
  projects,
  projectTasks,
  projectTimeEntries,
} from "../../packages/server/projects/tables";

const orgId = "11111111-1111-4111-8111-111111111111";
const outsideOrgId = "22222222-2222-4222-8222-222222222222";
const employeeId = "00000000-0000-4000-8000-000000000001";
const manager = randomUUID();
const teammate = randomUUID();
const outside = randomUUID();
const buyer = randomUUID();
const accounts = [manager, teammate, outside, buyer];

beforeAll(async () => {
  await db.insert(appUsers).values(
    accounts.map((id) => ({
      id,
      issuer: "project-test",
      subject: id,
      orgId: id === outside ? outsideOrgId : orgId,
      roleCode: id === buyer ? "PURCHASER" : "SALES_MANAGER",
      dataScope: "ORG",
    })),
  );
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(projectTimeEntries)
      .where(inArray(projectTimeEntries.createdBy, accounts));
    await tx
      .delete(projectTasks)
      .where(inArray(projectTasks.createdBy, accounts));
    await tx.delete(projects).where(inArray(projects.createdBy, accounts));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, accounts));
    await tx.delete(appUsers).where(inArray(appUsers.id, accounts));
  });
});

it("프로젝트와 작업을 조직 범위로 관리하고 투입시간의 실제원가를 합산한다", async () => {
  const me = await resolveActorContext(manager);
  const peer = await resolveActorContext(teammate);
  const foreign = await resolveActorContext(outside);
  const denied = await resolveActorContext(buyer);
  const create = {
    action: "project",
    requestId: randomUUID(),
    orgId,
    title: "가상 구축 프로젝트",
    ownerId: employeeId,
    budget: "100000",
  };
  await expect(applyProjectCommand(denied, create)).rejects.toMatchObject({
    status: 403,
  });
  await expect(applyProjectCommand(foreign, create)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    applyProjectCommand(foreign, { ...create, orgId: outsideOrgId }),
  ).rejects.toMatchObject({ status: 404 });
  const project = await applyProjectCommand(me, create);
  expect(await applyProjectCommand(me, create)).toEqual(project);
  await expect(
    projectsWorkspace(foreign, { projectId: project.id }),
  ).rejects.toMatchObject({ status: 404 });
  const task = await applyProjectCommand(me, {
    action: "task",
    requestId: randomUUID(),
    orgId,
    projectId: project.id,
    ownerId: employeeId,
    title: "현장 설정",
  });
  const time = {
    action: "time",
    requestId: randomUUID(),
    orgId,
    taskId: task.id,
    employeeId,
    date: "2026-11-28",
    minutes: 45,
    hourlyRate: "40001",
  };
  await expect(applyProjectCommand(me, time)).rejects.toMatchObject({
    status: 409,
  });
  const start = {
    action: "status",
    requestId: randomUUID(),
    orgId,
    taskId: task.id,
    status: "DOING",
    rowVersion: 1,
  };
  const updates = await Promise.allSettled([
    applyProjectCommand(me, start),
    applyProjectCommand(peer, { ...start, requestId: randomUUID() }),
  ]);
  expect(
    updates.filter((update) => update.status === "fulfilled"),
  ).toHaveLength(1);
  expect(updates.find((update) => update.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  const logged = await applyProjectCommand(me, time);
  expect(await applyProjectCommand(me, time)).toEqual(logged);
  await applyProjectCommand(peer, {
    ...time,
    requestId: randomUUID(),
    date: "2026-11-29",
    minutes: 30,
    hourlyRate: "25001",
  });
  await applyProjectCommand(me, {
    ...start,
    requestId: randomUUID(),
    rowVersion: 2,
    status: "DONE",
  });
  await expect(
    applyProjectCommand(peer, { ...time, requestId: randomUUID() }),
  ).rejects.toMatchObject({ status: 409 });
  const result = await projectsWorkspace(peer, {
    orgId,
    projectId: project.id,
  });
  expect(result.detail).toMatchObject({
    project: {
      id: project.id,
      budget: "100000",
      actualCost: "42502",
      minutes: 75,
      tasks: 1,
      completed: 1,
    },
    tasks: [
      {
        id: task.id,
        status: "DONE",
        rowVersion: 3,
        actualCost: "42502",
        minutes: 75,
      },
    ],
    time: [{ cost: "12501" }, { cost: "30001" }],
  });
  const audit = await db
    .select()
    .from(auditEvents)
    .where(inArray(auditEvents.actorId, [manager, teammate]));
  expect(
    audit.filter(
      (event) =>
        event.action === "projects.time" && event.outcome === "SUCCESS",
    ),
  ).toHaveLength(2);
});
