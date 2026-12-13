import { and, asc, desc, eq, isNull, lte } from "drizzle-orm";
import { z } from "zod";
import {
  payScheduleCommand,
  scheduleMonth,
  type PayScheduleView,
} from "../../contracts/pay-schedule";
import type { ExecutionContext } from "../../core/authz";
import { policyForRole } from "../../core/authz";
import { monthEnd, shiftDay } from "../../core/day-work";
import { businessDate } from "../../core/time-zone";
import {
  approvalActor,
  approvalWrite,
  command,
  type ApprovalTx,
} from "../approvals/service";
import { requireManager, type PayrollActor, payrollForbidden } from "./access";
import { serverTime } from "../attendance/service";
import { loadWorkCalendar } from "../attendance/schedule";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { organizations } from "../db/schema";
import { paySchedules as rules } from "./pay-schedule-tables";

const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
const conflict = (message: string) =>
  new ApiError(409, "VERSION_CONFLICT", message);
function globalScope(ctx: ExecutionContext, actor: PayrollActor) {
  return ctx.dataScope === "ALL" && actor.dataScope === "ALL";
}
export async function readPayDateSuggestion(
  tx: ApprovalTx,
  orgId: string,
  month: string,
): Promise<PayScheduleView["suggestion"]> {
  const [rule] = await tx
    .select()
    .from(rules)
    .where(
      and(
        eq(rules.orgId, orgId),
        isNull(rules.cancelledAt),
        lte(rules.effectiveMonth, month),
      ),
    )
    .orderBy(desc(rules.effectiveMonth))
    .limit(1);
  if (!rule) return null;
  const payMonth =
    rule.monthOffset === 1
      ? shiftDay(monthEnd(month + "-01"), 1).slice(0, 7)
      : month;
  const end = monthEnd(payMonth + "-01");
  const baseDate =
    rule.day === null
      ? end
      : payMonth +
        "-" +
        String(Math.min(rule.day, Number(end.slice(-2)))).padStart(2, "0");
  let payDate = baseDate;
  const direction = rule.adjustment === "PREVIOUS" ? -1 : 1;
  if (rule.adjustment !== "NONE") {
    let found = false;
    while (!found) {
      const limit = shiftDay(payDate, 13 * direction);
      const marks = await loadWorkCalendar(
        tx,
        orgId,
        direction > 0 ? payDate : limit,
        direction > 0 ? limit : payDate,
      );
      const calendar = new Map(marks.map((m) => [m.date, m.kind]));
      for (let i = 0; i < 14; i++) {
        const weekday = new Date(payDate + "T00:00:00Z").getUTCDay(),
          mark = calendar.get(payDate);
        if (mark ? mark === "WORKDAY" : weekday > 0 && weekday < 6) {
          found = true;
          break;
        }
        payDate = shiftDay(payDate, direction);
      }
    }
  }
  return { ruleId: rule.id, label: rule.label, baseDate, payDate };
}
export async function readPaySchedules(
  ctx: ExecutionContext,
  params: URLSearchParams,
): Promise<PayScheduleView> {
  const query = z
    .strictObject({
      orgId: z.uuid().optional(),
      month: scheduleMonth.optional(),
    })
    .safeParse(Object.fromEntries(params));
  if (!query.success) throw invalid("조직과 조회 귀속월을 확인하세요.");
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      requireManager(ctx, actor);
      if (!["ORG", "ALL"].includes(ctx.dataScope)) throw payrollForbidden();
      if (
        !globalScope(ctx, actor) &&
        (!actor.orgId || (query.data.orgId && actor.orgId !== query.data.orgId))
      )
        throw payrollForbidden();
      const orgs = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(
          globalScope(ctx, actor)
            ? undefined
            : eq(organizations.id, actor.orgId!),
        )
        .orderBy(asc(organizations.name), asc(organizations.id));
      const today = businessDate(await serverTime(tx)),
        orgId = query.data.orgId ?? orgs[0]?.id ?? null;
      if (orgId && !orgs.some((o) => o.id === orgId))
        throw new ApiError(
          404,
          "NOT_FOUND",
          "급여 처리 조직을 찾을 수 없습니다.",
        );
      const items = orgId
        ? await tx
            .select()
            .from(rules)
            .where(eq(rules.orgId, orgId))
            .orderBy(desc(rules.effectiveMonth), desc(rules.id))
        : [];
      const canWrite = Boolean(
        ctx.fieldGrants.salary?.write &&
        policyForRole(actor.roleCode).fieldGrants.salary?.write,
      );
      return {
        today,
        orgId,
        organizations: orgs,
        canWrite,
        rules: items.map((r) => ({
          id: r.id,
          label: r.label,
          effectiveMonth: r.effectiveMonth,
          day: r.day,
          monthOffset: r.monthOffset,
          adjustment: r.adjustment,
          cancelled: !!r.cancelledAt,
        })),
        suggestion: orgId
          ? await readPayDateSuggestion(
              tx,
              orgId,
              query.data.month ?? today.slice(0, 7),
            )
          : null,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
export async function changePaySchedule(ctx: ExecutionContext, raw: unknown) {
  const parsed = payScheduleCommand.safeParse(raw);
  if (!parsed.success)
    throw invalid("지급 기준의 조직, 적용 월과 지급일을 확인하세요.");
  const data = parsed.data,
    op = "payroll.schedule." + data.action;
  return approvalWrite(ctx, op, async (tx, actor) => {
    requireManager(ctx, actor, true);
    if (!["ORG", "ALL"].includes(ctx.dataScope)) throw payrollForbidden();
    if (!globalScope(ctx, actor) && actor.orgId !== data.orgId)
      throw payrollForbidden();
    return command(
      tx,
      ctx,
      actor,
      op,
      data.requestId,
      data,
      async () => {
        const [org] = await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, data.orgId))
          .for("no key update");
        if (!org)
          throw new ApiError(
            404,
            "NOT_FOUND",
            "급여 처리 조직을 찾을 수 없습니다.",
          );
        const now = await serverTime(tx),
          current = businessDate(now).slice(0, 7);
        const [latest] = await tx
          .select()
          .from(rules)
          .where(and(eq(rules.orgId, org.id), isNull(rules.cancelledAt)))
          .orderBy(desc(rules.effectiveMonth))
          .limit(1);
        if (data.action === "cancel") {
          if (
            !latest ||
            latest.id !== data.id ||
            latest.effectiveMonth <= current
          )
            throw conflict("마지막 미래 지급 기준만 취소할 수 있습니다.");
          await tx
            .update(rules)
            .set({ cancelledAt: now, cancelledBy: actor.id })
            .where(eq(rules.id, data.id));
          return { id: data.id };
        }
        if ((latest?.id ?? null) !== data.previousId)
          throw conflict("지급 기준이 변경되었습니다. 다시 조회하세요.");
        if (
          data.effectiveMonth < current ||
          (latest && data.effectiveMonth <= latest.effectiveMonth)
        )
          throw invalid(
            "현재 귀속월 이후이면서 마지막 기준보다 늦은 적용 월을 선택하세요.",
          );
        const [r] = await tx
          .insert(rules)
          .values({
            orgId: org.id,
            createdBy: actor.id,
            effectiveMonth: data.effectiveMonth,
            label: data.label,
            day: data.day,
            monthOffset: data.monthOffset,
            adjustment: data.adjustment,
          })
          .returning({ id: rules.id });
        return r;
      },
      data.action === "cancel"
        ? ["cancelledAt"]
        : ["effectiveMonth", "day", "monthOffset", "adjustment", "label"],
    );
  });
}
