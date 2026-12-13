import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  dayQuery,
  punchCommand,
  type MyAttendance,
  type TeamAttendance,
  type Punch,
} from "../../contracts/attendance";
import { can, policyForRole, type ExecutionContext } from "../../core/authz";
import {
  dayBounds,
  nextPunches,
  stateAfter,
  summarizeDay,
} from "../../core/attendance";
import { businessDate } from "../../core/time-zone";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  appUsers,
  attendancePunches as punches,
  auditEvents,
  punchCorrections,
  employees,
  organizations,
} from "../db/schema";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type EventRow = typeof punches.$inferSelect;
const forbidden = () =>
  new ApiError(
    403,
    "FORBIDDEN",
    "근태를 사용할 권한 또는 사원 연결을 확인하세요.",
  );
const stale = () =>
  new ApiError(
    409,
    "CONFLICT",
    "타각 상태가 변경되었습니다. 기록을 확인하고 다시 시도하세요.",
  );
export async function identity(
  tx: Tx,
  ctx: ExecutionContext,
  team: boolean,
  write = false,
) {
  const permission = team ? "attendance.team" : "attendance.self";
  if (ctx.principal.kind !== "user" || !can(ctx, permission)) throw forbidden();
  const q = tx
    .select()
    .from(appUsers)
    .where(eq(appUsers.id, ctx.principal.actorId));
  const [actor] = await (write ? q.for("share") : q);
  if (
    !actor?.active ||
    actor.authzVersion !== ctx.principal.authzVersion ||
    !policyForRole(actor.roleCode).permissions.has(permission) ||
    !actor.employeeId ||
    !actor.orgId
  )
    throw forbidden();
  if (team && !["ALL", "ORG"].includes(actor.dataScope)) throw forbidden();
  const employee = tx
    .select({
      id: employees.id,
      orgId: employees.orgId,
      status: employees.status,
    })
    .from(employees)
    .where(
      and(
        eq(employees.id, actor.employeeId),
        eq(employees.orgId, actor.orgId),
        isNull(employees.deletedAt),
      ),
    );
  const [person] = await (write ? employee.for("update") : employee);
  if (!person) throw forbidden();
  return { person, actorId: actor.id };
}
export async function serverTime(tx: Tx) {
  const result = await tx.execute<{ stamp: string }>(
    sql`select clock_timestamp()::text as stamp`,
  );
  return new Date(result.rows[0].stamp);
}
const dto = (r: EventRow): Punch => ({
  id: r.requestId,
  kind: r.kind,
  at: r.at.toISOString(),
  ...(r.correctionId ? { corrected: true } : {}),
});
function period(day: string | null, now: Date) {
  const today = businessDate(now);
  if (day !== null && (!dayQuery.safeParse(day).success || day > today))
    throw new ApiError(422, "VALIDATION", "오늘 또는 이전 날짜를 선택하세요.");
  const date = day ?? today;
  const { start, end } = dayBounds(date);
  return {
    date,
    start,
    end,
    until: new Date(Math.min(end.getTime(), now.getTime())),
    isToday: date === today,
  };
}
async function dailyRows(
  tx: Tx,
  ids: string[],
  p: ReturnType<typeof period>,
  org?: string,
) {
  if (!ids.length) return [];
  const within = inArray(punches.employeeId, ids);
  const prior = await tx
    .selectDistinctOn([punches.employeeId])
    .from(punches)
    .where(and(within, lt(punches.at, p.start)))
    .orderBy(punches.employeeId, desc(punches.at), desc(punches.seq));
  const events = await tx
    .select()
    .from(punches)
    .where(
      and(
        within,
        gte(punches.at, p.start),
        lt(punches.at, p.end),
        lte(punches.at, p.until),
      ),
    )
    .orderBy(asc(punches.at), asc(punches.seq));
  return ids.map((id) => {
    const before = prior.find((r) => r.employeeId === id);
    const rows = events.filter((r) => r.employeeId === id);
    const visible = (r: EventRow) => !org || r.orgId === org;
    const visibleEvents = rows.filter(visible).map(dto);
    // 전 소속 이벤트는 합산 구간만 끊고 응답에는 노출하지 않는다.
    const timeline = org
      ? rows.map((r) =>
          visible(r) ? dto(r) : { ...dto(r), kind: "OUT" as const },
        )
      : visibleEvents;
    const summary = summarizeDay(
      p.start,
      p.until,
      before && visible(before) ? before.kind : undefined,
      timeline,
    );
    return {
      ...summary,
      events: visibleEvents,
      previousId: rows.at(-1)?.requestId ?? before?.requestId ?? null,
    };
  });
}
export function readAttendance(
  ctx: ExecutionContext,
  day: string | null,
): Promise<MyAttendance> {
  return db.transaction(
    async (tx) => {
      const { person } = await identity(tx, ctx, false);
      const now = await serverTime(tx),
        p = period(day, now);
      const [result] = await dailyRows(tx, [person.id], p);
      return {
        ...result,
        date: p.date,
        asOf: now.toISOString(),
        isToday: p.isToday,
        canPunch: person.status === "ACTIVE" && p.isToday,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export async function recordPunch(ctx: ExecutionContext, body: unknown) {
  const parsed = punchCommand.safeParse(body);
  if (!parsed.success)
    throw new ApiError(422, "VALIDATION", "타각 요청을 확인하세요.");
  const cmd = parsed.data;
  return db.transaction(async (tx) => {
    const { person, actorId } = await identity(tx, ctx, false, true);
    const [existing] = await tx
      .select()
      .from(punches)
      .where(
        and(
          eq(punches.employeeId, person.id),
          eq(punches.requestId, cmd.requestId),
        ),
      );
    if (existing) {
      if (
        existing.kind !== cmd.kind ||
        existing.previousId !== cmd.previousId ||
        existing.actorId !== actorId
      )
        throw stale();
      return dto(existing);
    }
    if (person.status !== "ACTIVE") throw forbidden();
    const [last] = await tx
      .select()
      .from(punches)
      .where(eq(punches.employeeId, person.id))
      .orderBy(desc(punches.at), desc(punches.seq))
      .limit(1);
    if (
      (last?.requestId ?? null) !== cmd.previousId ||
      !nextPunches[stateAfter(last?.kind)].includes(cmd.kind)
    )
      throw stale();
    const at = await serverTime(tx);
    if (last && at < last.at) throw stale();
    const [event] = await tx
      .insert(punches)
      .values({
        ...cmd,
        at,
        employeeId: person.id,
        orgId: person.orgId,
        actorId,
      })
      .returning();
    await tx.insert(auditEvents).values({
      actorId,
      correlationId: ctx.correlationId,
      action: "attendance.punch",
      outcome: "SUCCESS",
      source: "web",
      subjectIds: [person.id, event.requestId],
      changedFields: ["kind", "at"],
    });
    return dto(event);
  });
}
export async function readTeamAttendance(
  ctx: ExecutionContext,
  day: string | null,
  rawPage: string | null,
): Promise<TeamAttendance> {
  const page = z.coerce
    .number()
    .int()
    .min(1)
    .max(100000)
    .safeParse(rawPage ?? 1);
  if (!page.success)
    throw new ApiError(422, "VALIDATION", "페이지를 확인하세요.");
  const size = 25;
  return db.transaction(
    async (tx) => {
      const { person } = await identity(tx, ctx, true);
      const p = period(day, await serverTime(tx));
      const [org] = await tx
        .select({ name: organizations.name })
        .from(organizations)
        .where(eq(organizations.id, person.orgId));
      const members = await tx
        .select({
          id: employees.id,
          employeeNo: employees.employeeNo,
          name: employees.name,
        })
        .from(employees)
        .where(
          and(eq(employees.orgId, person.orgId), isNull(employees.deletedAt)),
        )
        .orderBy(employees.employeeNo, employees.id)
        .limit(size + 1)
        .offset((page.data - 1) * size);
      const shown = members.slice(0, size);
      const pending = shown.length
        ? await tx
            .select({
              employeeId: punchCorrections.employeeId,
              day: sql<string>`min(${punchCorrections.day})::text`,
            })
            .from(punchCorrections)
            .where(
              and(
                eq(punchCorrections.orgId, person.orgId),
                eq(punchCorrections.status, "pending"),
                inArray(
                  punchCorrections.employeeId,
                  shown.map((m) => m.id),
                ),
              ),
            )
            .groupBy(punchCorrections.employeeId)
        : [];
      const summaries = await dailyRows(
        tx,
        shown.map((e) => e.id),
        p,
        person.orgId,
      );
      return {
        date: p.date,
        organization: org.name,
        page: page.data,
        hasNext: members.length > size,
        rows: shown.map((e, i) => ({
          employeeNo: e.employeeNo,
          name: e.name,
          pendingDate: pending.find((c) => c.employeeId === e.id)?.day ?? null,
          state: summaries[i].state,
          workedMinutes: summaries[i].workedMinutes,
          events: summaries[i].events,
          carriedIn: summaries[i].carriedIn,
        })),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
