import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { db } from "../../packages/server/db";
import {
  appUsers,
  approvalRequests,
  auditEvents,
  commandResults,
  educationCourses,
  educationDrafts,
  educationSubmissions,
  employees,
  organizations,
} from "../../packages/server/db/schema";
import {
  assignRequiredTraining,
  getRequiredTraining,
  recordTrainingCompletion,
} from "../../packages/server/training/requirements";
import {
  readTraining,
  saveTrainingCourse,
  saveTrainingOffering,
} from "../../packages/server/training/service";
import {
  trainingCourses,
  trainingOfferings,
  trainingRequirements,
  trainingTargets,
} from "../../packages/server/training/tables";

const hr = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const org = randomUUID();
const foreignOrg = randomUUID();
const admin = randomUUID();
const member = randomUUID();
const peer = randomUUID();
const visitor = randomUUID();
const manager = randomUUID();
const lateHire = randomUUID();
const onLeave = randomUUID();
const retired = randomUUID();
const deleted = randomUUID();
const ids = [
  member,
  peer,
  visitor,
  manager,
  lateHire,
  onLeave,
  retired,
  deleted,
];
const courseIds: string[] = [];
const legacyCourseIds: string[] = [];
const draftIds: string[] = [];
const approvalIds: string[] = [];
const prefix = randomUUID().slice(0, 8).toUpperCase();
const read = (id?: string) =>
  new URLSearchParams(id ? { rule: id } : undefined);
function offset(iso: string, days: number) {
  const date = new Date(iso + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

beforeAll(async () => {
  await db.transaction(async (tx) => {
    await tx.insert(organizations).values([
      { id: org, code: prefix + "-A", name: "필수교육 검사 조직" },
      { id: foreignOrg, code: prefix + "-B", name: "별도 검사 조직" },
    ]);
    await tx.insert(employees).values(
      ids.map((id, index) => ({
        id,
        orgId: id === visitor ? foreignOrg : org,
        employeeNo: prefix + "-" + index,
        name: "검사 사원 " + index,
        hireDate: id === lateHire ? "2099-01-01" : "2020-01-01",
        status:
          id === onLeave ? "LEAVE" : id === retired ? "RETIRED" : "ACTIVE",
        retiredOn: id === retired ? "2024-01-01" : null,
        deletedAt: id === deleted ? new Date() : null,
      })),
    );
    await tx.insert(appUsers).values(
      [member, peer, visitor, manager, admin].map((id) => ({
        id,
        employeeId: id === admin ? null : id,
        orgId: id === admin ? null : id === visitor ? foreignOrg : org,
        issuer: "required-training-test",
        subject: id,
        dataScope: id === admin ? "ALL" : id === manager ? "ORG" : "SELF",
        roleCode:
          id === admin
            ? "HR_ADMIN"
            : id === manager
              ? "ORG_MANAGER"
              : "PURCHASE_REQUESTER",
      })),
    );
  });
});

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(educationSubmissions)
      .where(inArray(educationSubmissions.approvalId, approvalIds));
    await tx
      .delete(educationDrafts)
      .where(inArray(educationDrafts.id, draftIds));
    await tx
      .delete(approvalRequests)
      .where(inArray(approvalRequests.id, approvalIds));
    await tx
      .delete(trainingTargets)
      .where(inArray(trainingTargets.employeeId, ids));
    await tx
      .delete(trainingRequirements)
      .where(inArray(trainingRequirements.courseId, courseIds));
    await tx
      .delete(trainingOfferings)
      .where(inArray(trainingOfferings.courseId, courseIds));
    await tx
      .delete(educationCourses)
      .where(inArray(educationCourses.id, legacyCourseIds));
    await tx
      .delete(trainingCourses)
      .where(inArray(trainingCourses.id, courseIds));
    await tx
      .delete(commandResults)
      .where(
        inArray(commandResults.actorId, [
          member,
          peer,
          visitor,
          manager,
          admin,
        ]),
      );
    await tx
      .delete(appUsers)
      .where(inArray(appUsers.id, [member, peer, visitor, manager, admin]));
    await tx.delete(employees).where(inArray(employees.id, ids));
    await tx
      .delete(organizations)
      .where(inArray(organizations.id, [org, foreignOrg]));
  });
});

it("당일 재직 조직 명단을 고정하고 본인만 조회하며, 수료 근거를 확정한다", async () => {
  const hrContext = await resolveActorContext(hr);
  const secondAdmin = await resolveActorContext(admin);
  const organizationManager = await resolveActorContext(manager);
  const applicant = await resolveActorContext(member);
  const sameOrg = await resolveActorContext(peer);
  const otherOrg = await resolveActorContext(visitor);
  const { id: courseId } = await saveTrainingCourse(hrContext, {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    code: prefix + "-MAND",
    name: "합성 필수교육",
    active: true,
  });
  courseIds.push(courseId);
  const { today } = await getRequiredTraining(hrContext, read());
  const assign = {
    requestId: randomUUID(),
    orgId: org,
    courseId,
    dueOn: today,
  };
  await expect(
    assignRequiredTraining(organizationManager, assign),
  ).rejects.toMatchObject({ status: 403 });
  await expect(assignRequiredTraining(applicant, assign)).rejects.toMatchObject(
    { status: 403 },
  );
  await expect(
    assignRequiredTraining(hrContext, { ...assign, dueOn: offset(today, -1) }),
  ).rejects.toMatchObject({ status: 422 });
  const assignment = await assignRequiredTraining(hrContext, assign);
  expect(assignment.assigned).toBe(3);
  expect(await assignRequiredTraining(hrContext, assign)).toEqual(assignment);
  const concurrent = await Promise.allSettled([
    assignRequiredTraining(hrContext, { ...assign, requestId: randomUUID() }),
    assignRequiredTraining(secondAdmin, { ...assign, requestId: randomUUID() }),
  ]);
  expect(concurrent.map((value) => value.status)).toEqual([
    "rejected",
    "rejected",
  ]);
  for (const value of concurrent)
    expect(value).toMatchObject({ reason: { status: 409 } });
  const stored = await db
    .select()
    .from(trainingTargets)
    .where(eq(trainingTargets.requirementId, assignment.id));
  expect(new Set(stored.map((row) => row.employeeId))).toEqual(
    new Set([member, peer, manager]),
  );
  const overview = await getRequiredTraining(hrContext, read(assignment.id));
  expect(overview).toMatchObject({
    selectedId: assignment.id,
    total: 3,
    completed: 0,
  });
  expect(overview.rules).toContainEqual(
    expect.objectContaining({ id: assignment.id, dueOn: today }),
  );
  const self = await getRequiredTraining(applicant, read(assignment.id));
  expect(self).toMatchObject({ total: 1, completed: 0, organizations: [] });
  expect(self.targets).toEqual([
    expect.objectContaining({ employeeNo: prefix + "-0", completedOn: null }),
  ]);
  expect(
    (await getRequiredTraining(sameOrg, read(assignment.id))).targets,
  ).toEqual([
    expect.objectContaining({ employeeNo: prefix + "-1", completedOn: null }),
  ]);
  await expect(
    getRequiredTraining(otherOrg, read(assignment.id)),
  ).rejects.toMatchObject({ status: 404 });

  const targetId = self.targets[0].id;
  const classCode = prefix + "-C";
  const offering = await saveTrainingOffering(hrContext, {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    courseId,
    code: classCode,
    enrollFrom: today,
    enrollThrough: today,
    startsOn: today,
    endsOn: today,
    capacity: 10,
    open: true,
  });
  const [courseAdapter] = await db
    .select({ id: trainingOfferings.educationCourseId })
    .from(trainingOfferings)
    .where(eq(trainingOfferings.id, offering.id));
  legacyCourseIds.push(courseAdapter.id);
  const enrollment = await db.transaction(async (tx) => {
    const [draft] = await tx
      .insert(educationDrafts)
      .values({
        ownerId: member,
        courseId: courseAdapter.id,
        reason: "합성 승인된 수강 신청",
      })
      .returning({ id: educationDrafts.id });
    const [approval] = await tx
      .insert(approvalRequests)
      .values({
        kind: "education",
        title: classCode,
        ownerId: member,
        employeeId: member,
        orgId: org,
        organization: "필수교육 검사 조직",
        applicant: "검사 사원 0",
        status: "APPROVED",
        closedAt: new Date(),
      })
      .returning({ id: approvalRequests.id });
    await tx.insert(educationSubmissions).values({
      approvalId: approval.id,
      draftId: draft.id,
      courseId: courseAdapter.id,
      courseCode: classCode,
      courseName: "합성 필수교육",
      reason: "합성 승인된 수강 신청",
    });
    return { draftId: draft.id, approvalId: approval.id };
  });
  draftIds.push(enrollment.draftId);
  approvalIds.push(enrollment.approvalId);
  const approvedBeforeCompletion = (await readTraining(applicant)).history;
  expect(approvedBeforeCompletion).toEqual([
    expect.objectContaining({
      id: enrollment.approvalId,
      courseCode: classCode,
    }),
  ]);
  expect(
    (await getRequiredTraining(applicant, read(assignment.id))).completed,
  ).toBe(0);
  const completion = {
    requestId: randomUUID(),
    targetId,
    completedOn: today,
    evidence: "합성 이수증 A-01",
  };
  await expect(
    recordTrainingCompletion(organizationManager, completion),
  ).rejects.toMatchObject({ status: 403 });
  await expect(
    recordTrainingCompletion(applicant, completion),
  ).rejects.toMatchObject({ status: 403 });
  for (const invalid of [
    { ...completion, evidence: "  " },
    { ...completion, completedOn: offset(today, -1) },
    { ...completion, completedOn: offset(today, 1) },
  ]) {
    await expect(
      recordTrainingCompletion(hrContext, invalid),
    ).rejects.toMatchObject({ status: 422 });
  }
  expect(await recordTrainingCompletion(hrContext, completion)).toEqual({
    id: targetId,
  });
  expect(await recordTrainingCompletion(hrContext, completion)).toEqual({
    id: targetId,
  });
  await expect(
    recordTrainingCompletion(hrContext, {
      ...completion,
      requestId: randomUUID(),
      evidence: "다른 근거",
    }),
  ).rejects.toMatchObject({ status: 409 });
  const updated = await getRequiredTraining(applicant, read(assignment.id));
  expect(updated.targets).toEqual([
    expect.objectContaining({
      id: targetId,
      completedOn: today,
      evidence: completion.evidence,
    }),
  ]);
  expect(
    (await getRequiredTraining(sameOrg, read(assignment.id))).completed,
  ).toBe(0);
  expect((await readTraining(applicant)).history).toEqual(
    approvedBeforeCompletion,
  );
  const audits = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.correlationId, hrContext.correlationId),
        eq(auditEvents.outcome, "SUCCESS"),
      ),
    );
  expect(
    audits.filter((event) => event.action === "training.requirement.assign"),
  ).toHaveLength(1);
  expect(
    audits.filter((event) => event.action === "training.target.complete"),
  ).toHaveLength(1);
});

it("기한을 지나 확인된 실제 이수일과 원본 수료 근거를 보존한다", async () => {
  const ctx = await resolveActorContext(hr);
  const owner = await resolveActorContext(member);
  const { today } = await getRequiredTraining(ctx, read());
  const dueOn = offset(today, -1);
  const { id: courseId } = await saveTrainingCourse(ctx, {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    code: prefix + "-LATE",
    name: "합성 기한 경과 교육",
    active: true,
  });
  courseIds.push(courseId);
  const [requirement] = await db
    .insert(trainingRequirements)
    .values({
      orgId: org,
      courseId,
      dueOn,
      assignedOn: offset(dueOn, -1),
      year: Number(dueOn.slice(0, 4)),
    })
    .returning();
  const [target] = await db
    .insert(trainingTargets)
    .values({ requirementId: requirement.id, employeeId: member })
    .returning();
  const completion = {
    requestId: randomUUID(),
    targetId: target.id,
    completedOn: today,
    evidence: "기한 경과 후 수료증",
  };
  await recordTrainingCompletion(ctx, completion);
  const self = await getRequiredTraining(owner, read(requirement.id));
  expect(self.rules).toContainEqual(
    expect.objectContaining({ id: requirement.id, dueOn }),
  );
  expect(self.targets).toEqual([
    expect.objectContaining({
      id: target.id,
      completedOn: today,
      evidence: completion.evidence,
    }),
  ]);
});
