import { and, asc, desc, eq, isNull } from "drizzle-orm";
import {
  trainingCourseCommand,
  trainingOfferingCommand,
  type TrainingWorkspace,
} from "../../contracts/training";
import type { ExecutionContext } from "../../core/authz";
import { businessDate } from "../../core/time-zone";
import {
  approvalActor,
  approvalWrite,
  command,
  has,
  requireGrant,
} from "../approvals/service";
import { serverTime } from "../attendance/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  approvalRequests,
  educationCourses,
  educationSubmissions,
  employees,
} from "../db/schema";
import { reservedSeats, usedSeats } from "./enrollment";
import {
  trainingCourses as courses,
  trainingOfferings as offerings,
} from "./tables";

const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
const conflict = (message: string) => new ApiError(409, "CONFLICT", message);
const missing = () =>
  new ApiError(404, "NOT_FOUND", "교육 과정 또는 회차를 찾을 수 없습니다.");
const restricted = () =>
  new ApiError(403, "FORBIDDEN", "교육 관리 권한을 확인하세요.");

export async function readTraining(
  ctx: ExecutionContext,
): Promise<TrainingWorkspace> {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      const self = has(ctx, actor, "training.self");
      const canManage =
        has(ctx, actor, "training.manage") && actor.dataScope === "ALL";
      if (!self && !canManage) throw restricted();
      const today = businessDate(await serverTime(tx));
      const [person] =
        self && actor.employeeId && actor.orgId
          ? await tx
              .select({ id: employees.id })
              .from(employees)
              .where(
                and(
                  eq(employees.id, actor.employeeId),
                  eq(employees.orgId, actor.orgId),
                  isNull(employees.deletedAt),
                  eq(employees.status, "ACTIVE"),
                ),
              )
          : [];
      const canApply = Boolean(
        person &&
        has(ctx, actor, "education.draft") &&
        has(ctx, actor, "education.submit"),
      );
      const list = await tx
        .select({
          id: offerings.id,
          courseId: offerings.courseId,
          code: educationCourses.code,
          courseName: educationCourses.name,
          educationCourseId: offerings.educationCourseId,
          enrollFrom: offerings.enrollFrom,
          enrollThrough: offerings.enrollThrough,
          startsOn: offerings.startsOn,
          endsOn: offerings.endsOn,
          capacity: offerings.capacity,
          open: offerings.open,
          active: courses.active,
          rowVersion: offerings.rowVersion,
          reserved: reservedSeats,
        })
        .from(offerings)
        .innerJoin(courses, eq(courses.id, offerings.courseId))
        .innerJoin(
          educationCourses,
          eq(educationCourses.id, offerings.educationCourseId),
        )
        .orderBy(asc(offerings.startsOn), asc(educationCourses.code));
      const history = self
        ? await tx
            .select({
              id: approvalRequests.id,
              courseCode: educationSubmissions.courseCode,
              courseName: educationSubmissions.courseName,
              approvedAt: approvalRequests.closedAt,
            })
            .from(approvalRequests)
            .innerJoin(
              educationSubmissions,
              eq(educationSubmissions.approvalId, approvalRequests.id),
            )
            .where(
              and(
                eq(approvalRequests.ownerId, actor.id),
                eq(approvalRequests.status, "APPROVED"),
              ),
            )
            .orderBy(desc(approvalRequests.closedAt), desc(approvalRequests.id))
        : [];
      return {
        today,
        canManage,
        canApply,
        courses: canManage
          ? await tx.select().from(courses).orderBy(asc(courses.code))
          : [],
        offerings: list
          .map(({ active, ...offering }) => ({
            ...offering,
            available:
              active &&
              offering.open &&
              today >= offering.enrollFrom &&
              today <= offering.enrollThrough &&
              offering.reserved < offering.capacity,
          }))
          .filter((row) => canManage || row.available),
        history: history.flatMap((row) =>
          row.approvedAt
            ? [{ ...row, approvedAt: row.approvedAt.toISOString() }]
            : [],
        ),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function saveTrainingCourse(ctx: ExecutionContext, raw: unknown) {
  const parsed = trainingCourseCommand.safeParse(raw);
  if (!parsed.success) throw invalid("교육 과정 코드와 이름을 확인하세요.");
  const { requestId, id, rowVersion, ...values } = parsed.data;
  const operation = "training.course.save";
  return approvalWrite(ctx, operation, async (tx, actor) => {
    requireGrant(ctx, actor, "training.manage");
    if (actor.dataScope !== "ALL") throw restricted();
    return command(
      tx,
      ctx,
      actor,
      operation,
      requestId,
      parsed.data,
      async () => {
        if (!id) {
          const [created] = await tx
            .insert(courses)
            .values(values)
            .onConflictDoNothing()
            .returning({ id: courses.id });
          if (!created) throw conflict("이미 사용 중인 교육 과정 코드입니다.");
          return created;
        }
        const [course] = await tx
          .select()
          .from(courses)
          .where(eq(courses.id, id))
          .for("update");
        if (!course) throw missing();
        if (course.rowVersion !== rowVersion)
          throw conflict("과정이 변경되었습니다. 목록을 다시 조회하세요.");
        if (course.code !== values.code)
          throw invalid("등록한 교육 과정 코드는 고정됩니다.");
        await tx
          .update(courses)
          .set({ ...values, rowVersion: course.rowVersion + 1 })
          .where(eq(courses.id, id));
        return { id };
      },
      ["code", "name", "active"],
    );
  });
}

export async function saveTrainingOffering(
  ctx: ExecutionContext,
  raw: unknown,
) {
  const parsed = trainingOfferingCommand.safeParse(raw);
  if (!parsed.success)
    throw invalid("모집 기간, 교육 일정, 정원을 확인하세요.");
  const { requestId, id, rowVersion, code, ...values } = parsed.data;
  const operation = "training.offering.save";
  return approvalWrite(ctx, operation, async (tx, actor) => {
    requireGrant(ctx, actor, "training.manage");
    if (actor.dataScope !== "ALL") throw restricted();
    return command(
      tx,
      ctx,
      actor,
      operation,
      requestId,
      parsed.data,
      async () => {
        if (id) {
          const [offering] = await tx
            .select()
            .from(offerings)
            .where(eq(offerings.id, id))
            .for("update");
          if (!offering) throw missing();
          if (offering.rowVersion !== rowVersion)
            throw conflict("회차가 변경되었습니다. 목록을 다시 조회하세요.");
          const [adapter] = await tx
            .select({ code: educationCourses.code })
            .from(educationCourses)
            .where(eq(educationCourses.id, offering.educationCourseId));
          if (offering.courseId !== values.courseId || adapter.code !== code)
            throw invalid("등록한 교육 회차의 과정과 코드는 고정됩니다.");
          if (
            values.capacity < (await usedSeats(tx, offering.educationCourseId))
          )
            throw conflict("확보된 좌석 수보다 정원을 줄일 수 없습니다.");
          await tx
            .update(offerings)
            .set({ ...values, rowVersion: offering.rowVersion + 1 })
            .where(eq(offerings.id, id));
          return { id };
        }
        const [course] = await tx
          .select()
          .from(courses)
          .where(eq(courses.id, values.courseId))
          .for("share");
        if (!course?.active) throw invalid("사용 중인 교육 과정을 선택하세요.");
        const educationCourseId =
          "TR" + crypto.randomUUID().replaceAll("-", "").slice(0, 18);
        const [adapter] = await tx
          .insert(educationCourses)
          .values({
            id: educationCourseId,
            code,
            name: course.name,
            acceptingRequests: true,
          })
          .onConflictDoNothing()
          .returning({ id: educationCourses.id });
        if (!adapter) throw conflict("이미 사용 중인 교육 회차 코드입니다.");
        const [offering] = await tx
          .insert(offerings)
          .values({ ...values, educationCourseId })
          .returning({ id: offerings.id });
        return offering;
      },
      [
        "courseId",
        "code",
        "enrollFrom",
        "enrollThrough",
        "startsOn",
        "endsOn",
        "capacity",
        "open",
      ],
    );
  });
}
