import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";
import { resolveActorContext } from "../../packages/server/auth/context";
import { transitionApproval } from "../../packages/server/approvals/service";
import { db } from "../../packages/server/db";
import {
  approvalSteps,
  approvalRequests,
  educationSubmissions,
  educationDrafts,
  educationCourses,
} from "../../packages/server/db/schema";
import {
  reviewEducation,
  submitEducation,
} from "../../packages/server/education-requests/approval";
import {
  listEducationDrafts,
  saveEducationDraft,
} from "../../packages/server/education-requests/service";
import {
  readTraining,
  saveTrainingCourse,
  saveTrainingOffering,
} from "../../packages/server/training/service";
import {
  trainingCourses,
  trainingOfferings,
} from "../../packages/server/training/tables";

const applicantId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const managerId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const reviewerId = "33333333-3333-4333-8333-333333333333";
let courseId: string | undefined;
let educationCourseId: string | undefined;
const draftIds: string[] = [];
const approvalIds: string[] = [];

afterAll(async () => {
  await db.transaction(async (tx) => {
    await tx
      .delete(educationSubmissions)
      .where(inArray(educationSubmissions.approvalId, approvalIds));
    await tx
      .delete(approvalSteps)
      .where(inArray(approvalSteps.requestId, approvalIds));
    await tx
      .delete(approvalRequests)
      .where(inArray(approvalRequests.id, approvalIds));
    await tx
      .delete(educationDrafts)
      .where(inArray(educationDrafts.id, draftIds));
    if (courseId) {
      await tx
        .delete(trainingOfferings)
        .where(eq(trainingOfferings.courseId, courseId));
      await tx.delete(trainingCourses).where(eq(trainingCourses.id, courseId));
    }
    if (educationCourseId)
      await tx
        .delete(educationCourses)
        .where(eq(educationCourses.id, educationCourseId));
  });
});

it("개설 회차의 모집 상태와 정원, 기존 결재 및 본인만의 수강 승인 이력을 검증한다", async () => {
  const admin = await resolveActorContext(applicantId);
  const manager = await resolveActorContext(managerId);
  const reviewer = await resolveActorContext(reviewerId);
  const code = "T-" + randomUUID().slice(0, 8).toUpperCase();
  const create = {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    code,
    name: "합성 교육 과정",
    active: true,
  };
  await expect(saveTrainingCourse(manager, create)).rejects.toMatchObject({
    status: 403,
  });
  const course = await saveTrainingCourse(admin, create);
  courseId = course.id;
  expect(await saveTrainingCourse(admin, create)).toEqual(course);
  const offering = await saveTrainingOffering(admin, {
    requestId: randomUUID(),
    id: null,
    rowVersion: null,
    courseId,
    code,
    enrollFrom: "2020-01-01",
    enrollThrough: "2099-12-30",
    startsOn: "2099-12-30",
    endsOn: "2099-12-31",
    capacity: 1,
    open: true,
  });
  const visible = (await readTraining(admin)).offerings.find(
    (row) => row.id === offering.id,
  );
  expect(visible).toMatchObject({ available: true, reserved: 0 });
  educationCourseId = visible!.educationCourseId;
  expect(
    (await listEducationDrafts(admin)).courses.find(
      (item) => item.id === educationCourseId,
    )?.available,
  ).toBe(true);
  async function prepare() {
    const draft = await saveEducationDraft(admin, {
      requestId: randomUUID(),
      courseId: educationCourseId,
      reason: "합성 교육 신청 사유",
    });
    draftIds.push(draft.id);
    const review = await reviewEducation(admin, draft.id);
    return {
      draft,
      input: {
        requestId: randomUUID(),
        rowVersion: review.rowVersion,
        reviewToken: review.reviewToken,
      },
    };
  }
  const a = await prepare(),
    b = await prepare();
  const writes = await Promise.allSettled([
    submitEducation(admin, a.draft.id, a.input),
    submitEducation(admin, b.draft.id, b.input),
  ]);
  const successes = writes.filter((entry) => entry.status === "fulfilled");
  expect(successes).toHaveLength(1);
  expect(writes.find((entry) => entry.status === "rejected")).toMatchObject({
    reason: { status: 409 },
  });
  const approved = successes[0].value;
  approvalIds.push(approved.id);
  expect(
    (await readTraining(admin)).offerings.find((row) => row.id === offering.id),
  ).toMatchObject({ available: false, reserved: 1 });
  expect(
    (await listEducationDrafts(admin)).courses.find(
      (item) => item.id === educationCourseId,
    )?.available,
  ).toBe(false);
  const step = await transitionApproval(manager, approved.id, "decision", {
    requestId: randomUUID(),
    rowVersion: approved.rowVersion,
    decision: "APPROVED",
  });
  expect(step.status).toBe("PENDING");
  expect(
    (await readTraining(admin)).history.some((row) => row.id === approved.id),
  ).toBe(false);
  const decision = await transitionApproval(reviewer, approved.id, "decision", {
    requestId: randomUUID(),
    rowVersion: step.rowVersion,
    decision: "APPROVED",
  });
  expect(decision.status).toBe("APPROVED");
  expect((await readTraining(admin)).history).toContainEqual(
    expect.objectContaining({ id: approved.id, courseCode: code }),
  );
  expect(
    (await readTraining(reviewer)).history.some(
      (row) => row.id === approved.id,
    ),
  ).toBe(false);
});
