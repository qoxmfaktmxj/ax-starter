import { and, asc, count, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  completeTrainingTarget,
  publishTrainingRequirement,
  type RequiredTrainingView,
} from "../../contracts/required-training";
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
import { employees, organizations } from "../db/schema";
import {
  trainingCourses,
  trainingRequirements as rules,
  trainingTargets as targets,
} from "./tables";

const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
const denied = () =>
  new ApiError(403, "FORBIDDEN", "교육 관리 권한을 확인하세요.");
const missing = () =>
  new ApiError(404, "NOT_FOUND", "필수교육 대상을 찾을 수 없습니다.");
const pageSize = 25;

export async function getRequiredTraining(
  ctx: ExecutionContext,
  query: URLSearchParams,
): Promise<RequiredTrainingView> {
  const parsed = z
    .object({
      rule: z.uuid().optional(),
      page: z.coerce.number().int().min(1).max(100000).default(1),
    })
    .safeParse(Object.fromEntries(query));
  if (!parsed.success) throw invalid("교육 기준과 페이지를 확인하세요.");
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      const manager =
        has(ctx, actor, "training.manage") && actor.dataScope === "ALL";
      if (!manager && (!has(ctx, actor, "training.self") || !actor.employeeId))
        throw denied();
      const today = businessDate(await serverTime(tx));
      const employeeFilter = manager
        ? undefined
        : eq(targets.employeeId, actor.employeeId!);
      const ruleList = await tx
        .selectDistinct({
          id: rules.id,
          courseName: trainingCourses.name,
          orgName: organizations.name,
          dueOn: rules.dueOn,
        })
        .from(rules)
        .innerJoin(organizations, eq(organizations.id, rules.orgId))
        .innerJoin(trainingCourses, eq(trainingCourses.id, rules.courseId))
        .innerJoin(targets, eq(targets.requirementId, rules.id))
        .where(employeeFilter)
        .orderBy(desc(rules.dueOn), asc(trainingCourses.name), asc(rules.id));
      const selectedId = parsed.data.rule ?? ruleList[0]?.id ?? null;
      if (selectedId && !ruleList.some((r) => r.id === selectedId))
        throw missing();
      const orgs = manager
        ? await tx
            .select({ id: organizations.id, name: organizations.name })
            .from(organizations)
            .orderBy(asc(organizations.name), asc(organizations.id))
        : [];
      if (!selectedId)
        return {
          organizations: orgs,
          rules: [],
          selectedId,
          targets: [],
          total: 0,
          completed: 0,
          today,
        };
      const where = and(eq(targets.requirementId, selectedId), employeeFilter);
      const [summary] = await tx
        .select({ total: count(), completed: count(targets.completedOn) })
        .from(targets)
        .where(where);
      const rows = await tx
        .select({
          id: targets.id,
          employeeNo: employees.employeeNo,
          employeeName: employees.name,
          completedOn: targets.completedOn,
          evidence: targets.evidence,
        })
        .from(targets)
        .innerJoin(employees, eq(employees.id, targets.employeeId))
        .where(where)
        .orderBy(asc(employees.employeeNo), asc(targets.id))
        .limit(pageSize)
        .offset((parsed.data.page - 1) * pageSize);
      return {
        organizations: orgs,
        rules: ruleList,
        selectedId,
        targets: rows,
        ...summary,
        today,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function assignRequiredTraining(
  ctx: ExecutionContext,
  raw: unknown,
) {
  const input = publishTrainingRequirement.safeParse(raw);
  if (!input.success)
    throw invalid("과정, 대상 조직과 이수 기한을 확인하세요.");
  const { requestId, orgId, courseId, dueOn } = input.data;
  return approvalWrite(
    ctx,
    "training.requirement.assign",
    async (tx, actor) => {
      requireGrant(ctx, actor, "training.manage");
      if (actor.dataScope !== "ALL") throw denied();
      return command(
        tx,
        ctx,
        actor,
        "training.requirement.assign",
        requestId,
        input.data,
        async () => {
          const today = businessDate(await serverTime(tx));
          const [org] = await tx
            .select({ id: organizations.id })
            .from(organizations)
            .where(eq(organizations.id, orgId))
            .for("share");
          const [course] = await tx
            .select()
            .from(trainingCourses)
            .where(eq(trainingCourses.id, courseId))
            .for("share");
          if (!org || !course?.active || dueOn < today)
            throw invalid(
              "사용 중인 과정과 조직, 오늘 이후 기한을 선택하세요.",
            );
          const [rule] = await tx
            .insert(rules)
            .values({
              orgId,
              courseId,
              year: Number(dueOn.slice(0, 4)),
              dueOn,
              assignedOn: today,
            })
            .onConflictDoNothing()
            .returning({ id: rules.id });
          if (!rule)
            throw new ApiError(
              409,
              "CONFLICT",
              "같은 연도와 조직에 이미 배정한 과정입니다.",
            );
          const inserted =
            await tx.execute(sql`insert into ${targets} (requirement_id, employee_id)
        select ${rule.id}::uuid, ${employees.id} from ${employees}
        where ${employees.orgId} = ${orgId} and ${employees.status} = 'ACTIVE'
          and ${employees.hireDate} <= ${today} and ${employees.deletedAt} is null`);
          if (!inserted.rowCount)
            throw invalid("선택한 조직에 배정할 재직자가 없습니다.");
          return { id: rule.id, assigned: inserted.rowCount };
        },
        ["courseId", "orgId", "dueOn", "employeeId"],
      );
    },
  );
}

export async function recordTrainingCompletion(
  ctx: ExecutionContext,
  raw: unknown,
) {
  const input = completeTrainingTarget.safeParse(raw);
  if (!input.success) throw invalid("이수일과 수료 근거를 확인하세요.");
  const { requestId, targetId, completedOn, evidence } = input.data;
  return approvalWrite(ctx, "training.target.complete", async (tx, actor) => {
    requireGrant(ctx, actor, "training.manage");
    if (actor.dataScope !== "ALL") throw denied();
    return command(
      tx,
      ctx,
      actor,
      "training.target.complete",
      requestId,
      input.data,
      async () => {
        const [row] = await tx
          .select({
            assignedOn: rules.assignedOn,
            year: rules.year,
            completedOn: targets.completedOn,
          })
          .from(targets)
          .innerJoin(rules, eq(rules.id, targets.requirementId))
          .where(eq(targets.id, targetId))
          .for("update", { of: targets });
        if (!row) throw missing();
        if (row.completedOn)
          throw new ApiError(409, "CONFLICT", "이미 이수를 확인한 대상입니다.");
        const today = businessDate(await serverTime(tx));
        if (
          completedOn < row.assignedOn ||
          completedOn.slice(0, 4) < String(row.year) ||
          completedOn > today
        )
          throw invalid(
            "배정일과 교육 연도를 확인하고 오늘까지의 이수일을 입력하세요.",
          );
        await tx
          .update(targets)
          .set({ completedOn, evidence, recordedBy: actor.id })
          .where(eq(targets.id, targetId));
        return { id: targetId };
      },
      ["completedOn", "evidence", "recordedBy"],
    );
  });
}
