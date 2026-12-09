import { and, eq } from "drizzle-orm";
import type { ExecutionContext } from "../../core/authz";
import { resolvePolicy } from "../approvals/policies";
import { db } from "../db";
import {
  appUsers,
  educationDrafts,
  educationCourses,
  educationSubmissions,
} from "../db/schema";
import { ApiError } from "../auth/context";
import { checkTrainingSeat } from "../training/enrollment";
import {
  approvalActor,
  approvalWrite,
  command,
  conflict,
  createApproval,
  digest,
  notFound,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { submitCommand } from "../../contracts/approvals";
import type { EducationReview } from "../../contracts/education-requests";

type Account = typeof appUsers.$inferSelect;
const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
export async function assertOpenDraft(tx: ApprovalTx, draftId: string) {
  const [submitted] = await tx
    .select({ id: educationSubmissions.approvalId })
    .from(educationSubmissions)
    .where(eq(educationSubmissions.draftId, draftId));
  if (submitted)
    throw new ApiError(
      409,
      "ALREADY_SUBMITTED",
      "이미 접수된 신청입니다.",
      submitted.id,
    );
}
async function reviewData(
  tx: ApprovalTx,
  actor: Account,
  id: string,
  writing: boolean,
) {
  const query = tx
    .select()
    .from(educationDrafts)
    .where(
      and(eq(educationDrafts.id, id), eq(educationDrafts.ownerId, actor.id)),
    );
  const [draft] = await (writing ? query.for("update") : query.for("share"));
  if (!draft) throw notFound();
  await assertOpenDraft(tx, id);
  if (!draft.courseId || !draft.reason.trim())
    throw invalid("교육 과정과 신청 사유를 입력하세요.");
  if (!actor.employeeId || !actor.orgId)
    throw invalid("신청 계정의 사원과 소속 조직을 확인하세요.");
  const [course] = await tx
    .select()
    .from(educationCourses)
    .where(eq(educationCourses.id, draft.courseId))
    .for("share");
  if (!course?.acceptingRequests)
    throw invalid("모집 중인 교육 과정을 선택하세요.");
  const training = await checkTrainingSeat(
    tx,
    course.id,
    actor.employeeId,
    writing,
  );
  const { line, identity, policyVersionId } = await resolvePolicy(
    tx,
    actor,
    "education",
  );
  const header = {
    kind: "education",
    title: course.code + " / " + course.name,
    ...identity,
  };
  const snapshot = {
    courseId: course.id,
    courseCode: course.code,
    courseName: course.name,
    reason: draft.reason,
  };
  const review: EducationReview = {
    ...snapshot,
    rowVersion: draft.rowVersion,
    steps: line.map(({ label, name }) => ({ label, name })),
    reviewToken: digest({
      id,
      version: draft.rowVersion,
      snapshot,
      header,
      line,
      policyVersionId,
      training,
    }),
  };
  return { review, line, header, snapshot, policyVersionId };
}
export async function reviewEducation(ctx: ExecutionContext, id: string) {
  return db.transaction(async (tx) => {
    const actor = await approvalActor(tx, ctx);
    requireGrant(ctx, actor, "education.submit");
    return (await reviewData(tx, actor, id, false)).review;
  });
}
export function submitEducation(
  ctx: ExecutionContext,
  id: string,
  body: unknown,
) {
  const input = submitCommand.parse(body);
  const operation = "education.submit";
  return approvalWrite(ctx, operation, async (tx, actor) => {
    requireGrant(ctx, actor, "education.submit");
    const [owned] = await tx
      .select({ id: educationDrafts.id })
      .from(educationDrafts)
      .where(
        and(eq(educationDrafts.id, id), eq(educationDrafts.ownerId, actor.id)),
      );
    if (!owned) throw notFound();
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      { id, input },
      async () => {
        const { header, snapshot, line, review, policyVersionId } =
          await reviewData(tx, actor, id, true);
        if (
          input.rowVersion !== review.rowVersion ||
          input.reviewToken !== review.reviewToken
        )
          throw conflict();
        const result = await createApproval(tx, header, line, policyVersionId);
        await tx
          .insert(educationSubmissions)
          .values({ ...snapshot, approvalId: result.id, draftId: id });
        return result;
      },
    );
  });
}
export async function educationSnapshot(tx: ApprovalTx, id: string) {
  const [education] = await tx
    .select({
      courseId: educationSubmissions.courseId,
      courseCode: educationSubmissions.courseCode,
      courseName: educationSubmissions.courseName,
      reason: educationSubmissions.reason,
    })
    .from(educationSubmissions)
    .where(eq(educationSubmissions.approvalId, id));
  if (!education) throw notFound();
  return education;
}
