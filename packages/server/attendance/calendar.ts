import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  workCalendarCommand,
  workCalendarMonth,
  type WorkCalendar,
} from "../../contracts/day-work";
import { manualCalendarSource } from "../../contracts/national-holidays";
import { businessDate } from "../../core/time-zone";
import type { ExecutionContext } from "../../core/authz";
import { monthEnd } from "../../core/day-work";
import {
  approvalActor,
  approvalWrite,
  command,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";

import { db } from "../db";
import { dayWorkClosures, organizations, type appUsers } from "../db/schema";
import { leaveRequests } from "../leave/tables";
import { workCalendarDays } from "./calendar-tables";
import { loadWorkCalendar, lockWorkCalendar } from "./schedule";
import { serverTime } from "./service";
import { conflict as _conflict, forbidden, notFound } from "../errors";

const operation = "attendance.calendar.save";
const denied = () => forbidden("조직 근무 달력을 관리할 권한이 필요합니다.");
const missing = () => notFound("관리할 조직을 찾을 수 없습니다.");
const query = z.object({
  orgId: z.uuid().optional(),
  month: workCalendarMonth.optional(),
});

export function access(
  ctx: ExecutionContext,
  actor: typeof appUsers.$inferSelect,
) {
  requireGrant(ctx, actor, "attendance.team");
  if (ctx.dataScope === "ALL" && actor.dataScope === "ALL")
    return { all: true, orgId: actor.orgId };
  if (
    ctx.dataScope === "ORG" &&
    actor.dataScope === "ORG" &&
    actor.orgId &&
    ctx.principal.kind === "user" &&
    ctx.principal.orgId === actor.orgId
  )
    return { all: false, orgId: actor.orgId };
  throw denied();
}

async function hasClosure(tx: ApprovalTx, orgId: string, month: string) {
  const [row] = await tx
    .select({ month: dayWorkClosures.month })
    .from(dayWorkClosures)
    .where(
      and(eq(dayWorkClosures.orgId, orgId), eq(dayWorkClosures.month, month)),
    )
    .limit(1);
  return Boolean(row);
}

export function readWorkCalendar(
  ctx: ExecutionContext,
  raw: unknown,
): Promise<WorkCalendar> {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      const scope = access(ctx, actor);
      const { orgId: requested, month } = query.parse(raw);
      if (requested && !scope.all && requested !== scope.orgId) throw missing();
      const scopeOrgs = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(
          !scope.all && scope.orgId
            ? eq(organizations.id, scope.orgId)
            : undefined,
        )
        .orderBy(organizations.code);
      const orgId = requested ?? scope.orgId ?? scopeOrgs[0]?.id ?? null;
      if (!orgId)
        return { orgId, organizations: scopeOrgs, days: [], closed: false };
      if (!scopeOrgs.some((org) => org.id === orgId)) throw missing();
      const start =
        (month ?? businessDate(await serverTime(tx)).slice(0, 7)) + "-01";
      return {
        orgId,
        organizations: scopeOrgs,
        days: await loadWorkCalendar(tx, orgId, start, monthEnd(start)),
        closed: await hasClosure(tx, orgId, start.slice(0, 7)),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export function saveWorkCalendar(ctx: ExecutionContext, raw: unknown) {
  const input = workCalendarCommand.parse(raw);
  return approvalWrite(ctx, operation, async (tx, actor) => {
    const scope = access(ctx, actor);
    if (!scope.all && scope.orgId !== input.orgId) throw missing();
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, input.orgId));
    if (!org) throw missing();
    await lockWorkCalendar(tx, input.orgId);
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        if (await hasClosure(tx, input.orgId, input.date.slice(0, 7)))
          throw _conflict(
            "이미 마감한 근태가 있는 월의 달력은 바꿀 수 없습니다.",
            "WORK_CONFLICT",
          );
        const [leave] = await tx
          .select({ id: leaveRequests.id })
          .from(leaveRequests)
          .where(
            and(
              eq(leaveRequests.orgId, input.orgId),
              eq(leaveRequests.date, input.date),
              inArray(leaveRequests.status, ["PENDING", "APPROVED"]),
            ),
          )
          .limit(1);
        if (leave)
          throw _conflict(
            "신청 또는 승인된 휴가가 있는 날짜의 달력은 바꿀 수 없습니다.",
            "WORK_CONFLICT",
          );
        const [existing] = await tx
          .select()
          .from(workCalendarDays)
          .where(
            and(
              eq(workCalendarDays.orgId, input.orgId),
              eq(workCalendarDays.date, input.date),
            ),
          );
        if (existing?.rowVersion !== input.rowVersion)
          throw _conflict(
            "달력 항목이 변경됐습니다. 다시 조회하세요.",
            "WORK_CONFLICT",
          );
        const values = {
          kind: input.kind,
          name: input.name,
          savedBy: actor.id,
          // 수동으로 저장한 항목은 데이터셋 반영에서 덮어쓰지 않는다.
          source: manualCalendarSource,
        };
        const [result] = existing
          ? await tx
              .update(workCalendarDays)
              .set({ ...values, rowVersion: existing.rowVersion + 1 })
              .where(eq(workCalendarDays.id, existing.id))
              .returning({
                id: workCalendarDays.id,
                rowVersion: workCalendarDays.rowVersion,
              })
          : await tx
              .insert(workCalendarDays)
              .values({ ...values, orgId: input.orgId, date: input.date })
              .returning({
                id: workCalendarDays.id,
                rowVersion: workCalendarDays.rowVersion,
              });
        return result;
      },
      ["orgId", "date", "kind", "name", "rowVersion"],
    );
  });
}
