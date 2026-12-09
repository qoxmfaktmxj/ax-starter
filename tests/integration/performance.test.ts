import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { seoulDate } from "../../packages/core/attendance";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  commandResults,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  readPerformance,
  writePerformance,
} from "../../packages/server/performance/service";
import {
  performanceCycles,
  performanceReviews,
} from "../../packages/server/performance/tables";

const org = randomUUID(),
  other = randomUUID();
const admin = randomUUID(),
  evaluator = randomUUID(),
  employee = randomUUID(),
  outsider = randomUUID();
const accounts = [admin, evaluator, employee, outsider];
const number = (id: string) => id.slice(0, 15);
const request = () => ({ requestId: randomUUID() });

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values(
      [org, other].map((id) => ({
        id,
        code: number(id),
        name: "평가 검사 조직",
      })),
    );
    for (const id of accounts) {
      const orgId = id === outsider ? other : org;
      await tx.insert(employees).values({
        id,
        orgId,
        employeeNo: number(id),
        name: "평가 검사 사원",
        hireDate: "2020-01-01",
      });
      await tx.insert(appUsers).values({
        id,
        employeeId: id,
        orgId,
        issuer: "performance-test",
        subject: id,
        roleCode: id === admin || id === outsider ? "HR_ADMIN" : "ORG_MANAGER",
        dataScope: "ORG",
      });
    }
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, accounts));
    await tx
      .delete(performanceReviews)
      .where(eq(performanceReviews.orgId, org));
    await tx.delete(performanceCycles).where(eq(performanceCycles.orgId, org));
    await tx.delete(appUsers).where(inArray(appUsers.id, accounts));
    await tx.delete(employees).where(inArray(employees.id, accounts));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [org, other]));
  });
});

it("기간과 기준을 고정하고 배정 평가자만 제출, 확정 후 본인만 결과 조회", async () => {
  const manager = await resolveActorContext(admin);
  const reviewer = await resolveActorContext(evaluator);
  const subject = await resolveActorContext(employee);
  const foreignManager = await resolveActorContext(outsider);
  const today = seoulDate(new Date());
  const saveCycle = {
    ...request(),
    action: "saveCycle",
    id: null,
    rowVersion: null,
    orgId: org,
    title: "가상 평가",
    beginsOn: today,
    endsOn: today,
    criteria: [{ name: "목표 달성", description: "가상 지표의 결과를 확인" }],
  };
  await expect(writePerformance(subject, saveCycle)).rejects.toMatchObject({
    status: 403,
  });
  const { id: cycleId } = await writePerformance(manager, saveCycle);
  const cycle = new URLSearchParams({ cycle: cycleId });
  const createAssignment = {
    ...request(),
    action: "assign",
    cycleId,
    rowVersion: null,
    employeeNo: number(employee),
    evaluatorNo: number(evaluator),
  };
  await expect(
    writePerformance(foreignManager, createAssignment),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    writePerformance(manager, {
      ...createAssignment,
      evaluatorNo: number(employee),
    }),
  ).rejects.toMatchObject({ status: 422 });
  const { id } = await writePerformance(manager, createAssignment);
  await expect(writePerformance(manager, createAssignment)).resolves.toEqual({
    id,
  });
  await expect(
    writePerformance(manager, {
      ...saveCycle,
      ...request(),
      id: cycleId,
      rowVersion: 1,
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(readPerformance(subject, cycle)).resolves.toMatchObject({
    cycles: [],
    reviews: [],
    assignments: [],
    ownResults: [],
  });
  await expect(readPerformance(foreignManager, cycle)).resolves.toMatchObject({
    cycles: [],
    reviews: [],
    assignments: [],
    ownResults: [],
  });

  const submit = {
    ...request(),
    action: "submit",
    id,
    rowVersion: 1,
    scores: [4],
    feedback: "가상 평가 의견",
  };
  await expect(writePerformance(subject, submit)).rejects.toMatchObject({
    status: 404,
  });
  await expect(
    writePerformance(reviewer, { ...submit, scores: [4, 5] }),
  ).rejects.toMatchObject({ status: 422 });
  await expect(
    writePerformance(manager, {
      ...request(),
      action: "finalize",
      id,
      rowVersion: 1,
    }),
  ).rejects.toMatchObject({ status: 409 });
  await expect(readPerformance(reviewer, cycle)).resolves.toMatchObject({
    assignments: [{ id, result: null, status: "assigned" }],
    ownResults: [],
  });
  await expect(writePerformance(reviewer, submit)).resolves.toEqual({ id });
  await expect(writePerformance(reviewer, submit)).resolves.toEqual({ id });
  await expect(readPerformance(subject, cycle)).resolves.toMatchObject({
    ownResults: [],
  });
  await expect(
    writePerformance(foreignManager, {
      ...request(),
      action: "finalize",
      id,
      rowVersion: 2,
    }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    writePerformance(manager, {
      ...request(),
      action: "finalize",
      id,
      rowVersion: 2,
    }),
  ).resolves.toEqual({ id });
  await expect(readPerformance(subject, cycle)).resolves.toMatchObject({
    ownResults: [
      {
        id,
        status: "finalized",
        result: { scores: [4], feedback: "가상 평가 의견" },
      },
    ],
  });
  await expect(readPerformance(foreignManager, cycle)).resolves.toMatchObject({
    ownResults: [],
    reviews: [],
  });
});
