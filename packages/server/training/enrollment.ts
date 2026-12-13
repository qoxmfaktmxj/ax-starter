import { and, count, eq, inArray, sql } from "drizzle-orm";
import { businessDate } from "../../core/time-zone";
import type { ApprovalTx } from "../approvals/service";
import { serverTime } from "../attendance/service";
import { ApiError } from "../auth/context";
import { approvalRequests, educationSubmissions } from "../db/schema";
import { trainingCourses, trainingOfferings } from "./tables";

const seats = ["PENDING", "APPROVED"] as const;
export async function usedSeats(tx: ApprovalTx, educationCourseId: string) {
  const [row] = await tx
    .select({ total: count() })
    .from(educationSubmissions)
    .innerJoin(
      approvalRequests,
      eq(approvalRequests.id, educationSubmissions.approvalId),
    )
    .where(
      and(
        eq(educationSubmissions.courseId, educationCourseId),
        inArray(approvalRequests.status, seats),
      ),
    );
  return row.total;
}

export const reservedSeats = sql<number>`(
  select count(*)::int from ${educationSubmissions}
  join ${approvalRequests} on ${approvalRequests.id} = ${educationSubmissions.approvalId}
  where ${educationSubmissions.courseId} = ${trainingOfferings.educationCourseId}
  and ${approvalRequests.status} in ('PENDING', 'APPROVED')
)`;

export async function checkTrainingSeat(
  tx: ApprovalTx,
  courseId: string,
  employeeId: string,
  writing: boolean,
) {
  const query = tx
    .select()
    .from(trainingOfferings)
    .where(eq(trainingOfferings.educationCourseId, courseId));
  const [course] = await (writing ? query.for("update") : query.for("share"));
  if (!course) return;
  const [master] = await tx
    .select({
      active: trainingCourses.active,
      version: trainingCourses.rowVersion,
    })
    .from(trainingCourses)
    .where(eq(trainingCourses.id, course.courseId))
    .for("share");
  const today = businessDate(await serverTime(tx));
  if (
    !master.active ||
    !course.open ||
    today < course.enrollFrom ||
    today > course.enrollThrough
  )
    throw new ApiError(422, "VALIDATION", "모집 중인 교육 과정을 선택하세요.");
  const [duplicate] = await tx
    .select({ id: approvalRequests.id })
    .from(educationSubmissions)
    .innerJoin(
      approvalRequests,
      eq(approvalRequests.id, educationSubmissions.approvalId),
    )
    .where(
      and(
        eq(educationSubmissions.courseId, courseId),
        eq(approvalRequests.employeeId, employeeId),
        inArray(approvalRequests.status, seats),
      ),
    )
    .limit(1);
  if (duplicate)
    throw new ApiError(
      409,
      "CONFLICT",
      "이 회차에 접수 또는 승인된 신청이 있습니다.",
    );
  if ((await usedSeats(tx, courseId)) >= course.capacity)
    throw new ApiError(409, "CONFLICT", "교육 회차 정원이 찼습니다.");
  return { offeringVersion: course.rowVersion, courseVersion: master.version };
}
