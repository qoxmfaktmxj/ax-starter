import { and, asc, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  performanceCommand,
  type PerformanceReview,
  type PerformanceWorkspace,
} from "../../contracts/performance";
import { policyForRole, type ExecutionContext } from "../../core/authz";
import { businessDate } from "../../core/time-zone";
import {
  approvalActor,
  approvalWrite,
  command,
  has,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { db } from "../db";
import { appUsers, auditEvents, employees, organizations } from "../db/schema";
import {
  performanceCycles as cycles,
  performanceReviews as reviews,
} from "./tables";
import {
  conflict,
  forbidden as _forbidden,
  invalid,
  notFound,
} from "../errors";

type Actor = Awaited<ReturnType<typeof approvalActor>>;
const forbidden = () => _forbidden("평가 업무 권한을 확인하세요.");
const missing = () => notFound("접근 범위에서 평가를 찾을 수 없습니다.");

function manages(ctx: ExecutionContext, actor: Actor, write = false) {
  const current = policyForRole(actor.roleCode).fieldGrants.evaluation;
  return (
    has(ctx, actor, "performance.manage") &&
    current?.read &&
    ctx.fieldGrants.evaluation?.read &&
    (!write || (current.write && ctx.fieldGrants.evaluation.write)) &&
    (actor.dataScope === "ALL" ||
      (actor.dataScope === "ORG" && actor.orgId !== null))
  );
}
function manageOrg(ctx: ExecutionContext, actor: Actor, orgId: string) {
  if (!manages(ctx, actor, true)) throw forbidden();
  if (actor.dataScope === "ORG" && actor.orgId !== orgId) throw missing();
}

function view(row: typeof reviews.$inferSelect): PerformanceReview {
  return {
    id: row.id,
    cycleId: row.cycleId,
    rowVersion: row.rowVersion,
    status: row.finalizedAt
      ? "finalized"
      : row.submittedAt
        ? "submitted"
        : "assigned",
    snapshot: row.snapshot,
    result: row.result,
  };
}

export async function readPerformance(
  ctx: ExecutionContext,
  params: URLSearchParams,
): Promise<PerformanceWorkspace> {
  const selected = params.get("cycle");
  if (selected !== null && !z.uuid().safeParse(selected).success)
    throw invalid("평가 기간을 선택하세요.");
  return db.transaction(async (tx) => {
    const actor = await approvalActor(tx, ctx);
    const manager = manages(ctx, actor);
    const employeeId = has(ctx, actor, "performance.self")
      ? actor.employeeId
      : null;
    if (!manager && !employeeId) throw forbidden();
    const today = businessDate(new Date());
    const org = actor.dataScope === "ORG" && manager ? actor.orgId : null;
    const orgs = manager
      ? await tx
          .select({ id: organizations.id, name: organizations.name })
          .from(organizations)
          .where(org ? eq(organizations.id, org) : undefined)
          .orderBy(asc(organizations.name))
      : [];
    const cycleRows = manager
      ? await tx
          .select()
          .from(cycles)
          .where(org ? eq(cycles.orgId, org) : undefined)
          .orderBy(desc(cycles.beginsOn), asc(cycles.title))
      : [];
    const reviewRows =
      manager && selected
        ? await tx
            .select()
            .from(reviews)
            .where(
              and(
                eq(reviews.cycleId, selected),
                org ? eq(reviews.orgId, org) : undefined,
              ),
            )
            .orderBy(asc(reviews.id))
        : [];
    const assignments =
      employeeId && actor.orgId
        ? await tx
            .select()
            .from(reviews)
            .where(
              and(
                eq(reviews.evaluatorId, employeeId),
                eq(reviews.orgId, actor.orgId),
              ),
            )
            .orderBy(desc(reviews.submittedAt), asc(reviews.id))
        : [];
    const ownResults = employeeId
      ? await tx
          .select()
          .from(reviews)
          .where(
            and(
              eq(reviews.employeeId, employeeId),
              isNotNull(reviews.finalizedAt),
            ),
          )
          .orderBy(desc(reviews.finalizedAt), asc(reviews.id))
      : [];
    const assignedCycleIds = manager
      ? await tx
          .selectDistinct({ id: reviews.cycleId })
          .from(reviews)
          .where(org ? eq(reviews.orgId, org) : undefined)
      : [];
    const viewed = [
      ...new Set(
        [...reviewRows, ...assignments, ...ownResults].map((row) => row.id),
      ),
    ];
    if (viewed.length)
      await tx.insert(auditEvents).values({
        actorId: actor.id,
        correlationId: ctx.correlationId,
        action: "performance.sensitive_read",
        outcome: "SUCCESS",
        source: "web",
        subjectIds: viewed,
      });
    const assigned = new Set(assignedCycleIds.map((row) => row.id));
    return {
      today,
      organizations: orgs,
      cycles: cycleRows.map((row) => ({
        ...row,
        hasAssignments: assigned.has(row.id),
      })),
      reviews: reviewRows.map(view),
      assignments: assignments.map(view),
      ownResults: ownResults.map(view),
    };
  });
}

async function findEmployee(tx: ApprovalTx, orgId: string, number: string) {
  const [person] = await tx
    .select({
      id: employees.id,
      name: employees.name,
      employeeNo: employees.employeeNo,
    })
    .from(employees)
    .where(
      and(
        eq(employees.orgId, orgId),
        eq(employees.employeeNo, number),
        eq(employees.status, "ACTIVE"),
        isNull(employees.deletedAt),
      ),
    )
    .for("share");
  if (!person) throw notFound("평가 조직의 활성 사원을 확인하세요.");
  return person;
}

export async function writePerformance(ctx: ExecutionContext, input: unknown) {
  const parsed = performanceCommand.safeParse(input);
  if (!parsed.success) throw invalid("기간, 평가 기준 또는 점수를 확인하세요.");
  const data = parsed.data;
  const operation = "performance." + data.action;
  return approvalWrite(ctx, operation, async (tx, actor) => {
    if (data.action === "saveCycle") {
      manageOrg(ctx, actor, data.orgId);
      const [org] = await tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, data.orgId));
      if (!org) throw missing();
      return command(
        tx,
        ctx,
        actor,
        operation,
        data.requestId,
        data,
        async () => {
          if (data.beginsOn > data.endsOn)
            throw invalid("평가 종료일은 시작일 이후여야 합니다.");
          if (
            new Set(data.criteria.map((c) => c.name.toLowerCase())).size !==
            data.criteria.length
          )
            throw invalid("평가 기준 이름은 중복할 수 없습니다.");
          if ((data.id === null) !== (data.rowVersion === null))
            throw invalid("평가 기간 버전을 확인하세요.");
          const values = {
            orgId: data.orgId,
            title: data.title,
            beginsOn: data.beginsOn,
            endsOn: data.endsOn,
            criteria: data.criteria,
          };
          if (!data.id) {
            const [row] = await tx
              .insert(cycles)
              .values(values)
              .returning({ id: cycles.id });
            return row;
          }
          const [cycle] = await tx
            .select()
            .from(cycles)
            .where(and(eq(cycles.id, data.id), eq(cycles.orgId, data.orgId)))
            .for("update");
          if (!cycle) throw missing();
          if (cycle.rowVersion !== data.rowVersion)
            throw conflict(
              "평가 기간이 변경되었습니다. 다시 조회하세요.",
              "PERFORMANCE_CONFLICT",
            );
          const [review] = await tx
            .select({ id: reviews.id })
            .from(reviews)
            .where(eq(reviews.cycleId, cycle.id))
            .limit(1);
          if (review)
            throw conflict(
              "평가자가 배정된 기간은 기준을 변경할 수 없습니다.",
              "PERFORMANCE_CONFLICT",
            );
          await tx
            .update(cycles)
            .set({ ...values, rowVersion: cycle.rowVersion + 1 })
            .where(eq(cycles.id, cycle.id));
          return { id: cycle.id };
        },
        ["cycle", "criteria"],
      );
    }

    if (data.action === "assign") {
      if (!manages(ctx, actor, true)) throw forbidden();
      const [cycle] = await tx
        .select()
        .from(cycles)
        .where(eq(cycles.id, data.cycleId))
        .for("update");
      if (!cycle) throw missing();
      manageOrg(ctx, actor, cycle.orgId);
      return command(
        tx,
        ctx,
        actor,
        operation,
        data.requestId,
        data,
        async () => {
          if (businessDate(new Date()) > cycle.endsOn)
            throw conflict(
              "종료된 평가 기간에 배정할 수 없습니다.",
              "PERFORMANCE_CONFLICT",
            );
          if (data.employeeNo === data.evaluatorNo)
            throw invalid("대상 사원과 평가자는 달라야 합니다.");
          const employee = await findEmployee(tx, cycle.orgId, data.employeeNo);
          const evaluator = await findEmployee(
            tx,
            cycle.orgId,
            data.evaluatorNo,
          );
          const accounts = await tx
            .select()
            .from(appUsers)
            .where(
              and(
                eq(appUsers.employeeId, evaluator.id),
                eq(appUsers.orgId, cycle.orgId),
                eq(appUsers.active, 1),
              ),
            );
          if (
            !accounts.some((account) =>
              policyForRole(account.roleCode).permissions.has(
                "performance.self",
              ),
            )
          )
            throw invalid("평가 권한이 있는 활성 계정을 평가자로 지정하세요.");
          const [existing] = await tx
            .select()
            .from(reviews)
            .where(
              and(
                eq(reviews.cycleId, cycle.id),
                eq(reviews.employeeId, employee.id),
              ),
            )
            .for("update");
          if (
            (existing?.rowVersion ?? null) !== data.rowVersion ||
            existing?.submittedAt
          )
            throw conflict(
              "평가 배정 상태가 바뀌었거나 이미 결과를 제출했습니다.",
              "PERFORMANCE_CONFLICT",
            );
          const snapshot = {
            title: cycle.title,
            beginsOn: cycle.beginsOn,
            endsOn: cycle.endsOn,
            criteria: cycle.criteria,
            employeeNo: employee.employeeNo,
            employeeName: employee.name,
            evaluatorNo: evaluator.employeeNo,
            evaluatorName: evaluator.name,
          };
          if (existing) {
            await tx
              .update(reviews)
              .set({
                evaluatorId: evaluator.id,
                snapshot,
                rowVersion: existing.rowVersion + 1,
              })
              .where(eq(reviews.id, existing.id));
            return { id: existing.id };
          }
          const [row] = await tx
            .insert(reviews)
            .values({
              cycleId: cycle.id,
              orgId: cycle.orgId,
              employeeId: employee.id,
              evaluatorId: evaluator.id,
              snapshot,
            })
            .returning({ id: reviews.id });
          return row;
        },
        ["evaluator"],
      );
    }

    if (data.action === "submit") requireGrant(ctx, actor, "performance.self");
    else if (!manages(ctx, actor, true)) throw forbidden();
    const [row] = await tx
      .select()
      .from(reviews)
      .where(eq(reviews.id, data.id))
      .for("update");
    if (!row) throw missing();
    if (data.action === "submit") {
      if (actor.employeeId !== row.evaluatorId || actor.orgId !== row.orgId)
        throw missing();
    } else manageOrg(ctx, actor, row.orgId);
    return command(
      tx,
      ctx,
      actor,
      operation,
      data.requestId,
      data,
      async () => {
        if (row.rowVersion !== data.rowVersion || row.finalizedAt)
          throw conflict(
            "평가 상태가 변경되었습니다. 다시 조회하세요.",
            "PERFORMANCE_CONFLICT",
          );
        if (data.action === "submit") {
          const today = businessDate(new Date());
          if (
            row.submittedAt ||
            today < row.snapshot.beginsOn ||
            today > row.snapshot.endsOn
          )
            throw conflict(
              "평가 기간 중 한 번만 결과를 제출할 수 있습니다.",
              "PERFORMANCE_CONFLICT",
            );
          if (data.scores.length !== row.snapshot.criteria.length)
            throw invalid("모든 평가 기준의 점수를 입력하세요.");
        } else if (!row.submittedAt || !row.result)
          throw conflict(
            "평가자가 제출한 결과만 확정할 수 있습니다.",
            "PERFORMANCE_CONFLICT",
          );

        const now = new Date();
        const changes =
          data.action === "submit"
            ? {
                result: { scores: data.scores, feedback: data.feedback },
                submittedAt: now,
              }
            : { finalizedAt: now };
        await tx
          .update(reviews)
          .set({ ...changes, rowVersion: row.rowVersion + 1 })
          .where(eq(reviews.id, row.id));
        return { id: row.id };
      },
      ["status", "evaluation"],
    );
  });
}
