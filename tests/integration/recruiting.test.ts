import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { recruitmentCommand } from "../../packages/contracts/recruiting";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  auditEvents,
  commandResults,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  changeRecruiting,
  getRecruiting,
} from "../../packages/server/recruiting/service";
import {
  recruitmentCandidates,
  recruitmentPostings,
} from "../../packages/server/recruiting/tables";

const orgId = randomUUID();
const adminId = randomUUID();
const managerId = randomUUID();
const code = orgId.slice(0, 12).toUpperCase();
const email = code.toLowerCase() + "@example.test";
const actorIds = [adminId, managerId];

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .insert(organizations)
      .values({ id: orgId, code, name: "가상 채용 조직" });
    await tx.insert(appUsers).values([
      {
        id: adminId,
        issuer: code,
        subject: "admin",
        roleCode: "HR_ADMIN",
        dataScope: "ALL",
      },
      {
        id: managerId,
        issuer: code,
        subject: "manager",
        roleCode: "ORG_MANAGER",
        dataScope: "ORG",
        orgId,
      },
    ]);
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    const postings = await tx
      .select({ id: recruitmentPostings.id })
      .from(recruitmentPostings)
      .where(eq(recruitmentPostings.orgId, orgId));
    if (postings.length)
      await tx.delete(recruitmentCandidates).where(
        inArray(
          recruitmentCandidates.postingId,
          postings.map((entry) => entry.id),
        ),
      );
    await tx
      .delete(recruitmentPostings)
      .where(eq(recruitmentPostings.orgId, orgId));
    await tx
      .delete(commandResults)
      .where(inArray(commandResults.actorId, actorIds));
    await tx.delete(appUsers).where(inArray(appUsers.id, actorIds));
    await tx.delete(employees).where(eq(employees.orgId, orgId));
    await tx.delete(organizations).where(eq(organizations.id, orgId));
  });
});

it("중복 지원과 이중 입사를 막고 합격자 원장 등록 및 감사 기록을 남긴다", async () => {
  const admin = await resolveActorContext(adminId);
  const manager = await resolveActorContext(managerId);
  await expect(getRecruiting(manager, { page: 1 })).rejects.toMatchObject({
    status: 403,
  });
  const send = (action: Record<string, unknown>) =>
    changeRecruiting(
      admin,
      recruitmentCommand.parse({ requestId: randomUUID(), ...action }),
    );
  const { id: postingId } = await send({
    action: "createPosting",
    code,
    orgId,
    title: "가상 채용",
    position: "담당",
  });
  const candidate = {
    action: "createCandidate",
    postingId,
    name: "가상 지원자",
    email: email.toUpperCase(),
  };
  const { id: candidateId } = await send(candidate);
  await expect(send({ ...candidate, email })).rejects.toMatchObject({
    status: 409,
  });
  const hire = {
    action: "hire",
    candidateId,
    rowVersion: 1,
    hireDate: "2024-02-13",
    employeeNo: code,
  };
  await expect(send(hire)).rejects.toMatchObject({ status: 409 });
  await send({ action: "closePosting", postingId, rowVersion: 1 });
  await expect(
    send({ ...candidate, email: "closed@example.test" }),
  ).rejects.toMatchObject({ status: 409 });
  await send({
    action: "scheduleInterview",
    candidateId,
    rowVersion: 1,
    interviewAt: "2024-02-12T10:30",
  });
  await expect(
    send({ action: "pass", candidateId, rowVersion: 1 }),
  ).rejects.toMatchObject({ status: 409 });
  await send({ action: "pass", candidateId, rowVersion: 2 });

  const command = recruitmentCommand.parse({
    ...hire,
    requestId: randomUUID(),
    rowVersion: 3,
  });
  const [first, second] = await Promise.all([
    changeRecruiting(admin, command),
    changeRecruiting(admin, command),
  ]);
  expect(first).toEqual(second);
  await expect(send({ ...hire, rowVersion: 3 })).rejects.toMatchObject({
    status: 409,
  });
  const overview = await getRecruiting(admin, { postingId, page: 1 });
  expect(overview.candidates).toEqual([
    expect.objectContaining({
      id: candidateId,
      stage: "HIRED",
      employeeId: first.id,
      employeeNo: code,
      hireDate: "2024-02-13",
      email,
    }),
  ]);
  const [employee] = await db
    .select()
    .from(employees)
    .where(eq(employees.id, first.id));
  expect(employee).toMatchObject({
    employeeNo: code,
    orgId,
    position: "담당",
    status: "ACTIVE",
    email,
  });
  const audit = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.actorId, adminId),
        eq(auditEvents.action, "recruiting.hire"),
        eq(auditEvents.outcome, "SUCCESS"),
      ),
    );
  expect(audit).toHaveLength(1);
  expect(audit[0].subjectIds).toEqual([candidateId, postingId, first.id]);
});
