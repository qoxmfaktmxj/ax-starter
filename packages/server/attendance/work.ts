import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, lt, lte, isNull, or } from "drizzle-orm";
import { db } from "../db";
import {
  attendancePunches as punches,
  dayWorkPlans as plans,
  dayWorkClosures as closes,
  punchCorrections as fixes,
  employees,
  auditEvents,
} from "../db/schema";
import { identity, serverTime, type Tx } from "./service";

import type { ExecutionContext } from "../../core/authz";
import { dayBounds, stateAfter, nextPunches } from "../../core/attendance";
import { businessDate, businessUtcOffset } from "../../core/time-zone";
import {
  applyCalendarDays,
  assignShiftDates,
  compareDay,
  isOvernight,
  monthEnd,
  planClock,
  shiftDay,
  weekStart,
  totals,
} from "../../core/day-work";
import {
  workCommand,
  workDate,
  type Plan,
  type WorkCalendarMark,
  type WorkDay,
  type WorkSheet,
  type ExtraPunch,
} from "../../contracts/day-work";
import type { PunchKind } from "../../contracts/attendance";
import { getSettlementLeaves, reflectApprovedLeave } from "../leave/settlement";
import {
  effectiveWorkPlan,
  loadWorkCalendar,
  lockWorkCalendar,
  readEffectiveWorkSchedule,
} from "./schedule";
import {
  hasRegimeSettlement,
  listRegimePlans,
  type RegimePlan,
} from "./regime-plans";
import { workRegimeAssignments } from "./regime-tables";
import { conflict, forbidden, invalid, notFound } from "../errors";

type Person = {
  id: string;
  orgId: string;
  name: string;
  employeeNo: string;
  hireDate: string;
  retiredOn: string | null;
};
async function subject(
  tx: Tx,
  ctx: ExecutionContext,
  employeeNo: string | null,
  write = false,
) {
  const { person, actorId } = await identity(
    tx,
    ctx,
    employeeNo !== null,
    write,
  );
  const query = tx
    .select({
      id: employees.id,
      orgId: employees.orgId,
      name: employees.name,
      employeeNo: employees.employeeNo,
      hireDate: employees.hireDate,
      retiredOn: employees.retiredOn,
    })
    .from(employees)
    .where(
      and(
        eq(employees.orgId, person.orgId),
        isNull(employees.deletedAt),
        employeeNo !== null
          ? eq(employees.employeeNo, employeeNo)
          : eq(employees.id, person.id),
      ),
    );
  const [target] = await (write ? query.for("update") : query);
  if (!target) throw notFound("소속 직원을 찾을 수 없습니다.");
  return { target, actorId, self: target.id === person.id };
}
async function sheet(
  tx: Tx,
  target: Person,
  date: string,
  now: Date,
  self: boolean,
): Promise<WorkSheet> {
  const month = date.slice(0, 7),
    monthFirst = month + "-01",
    monthLast = monthEnd(date),
    weekFirst = weekStart(date),
    weekLast = shiftDay(weekFirst, 6);
  const from = weekFirst < monthFirst ? weekFirst : monthFirst,
    to = weekLast > monthLast ? weekLast : monthLast;
  // 전날의 익일 근무가 첫날로 넘어오고, 마지막 날의 익일 근무는 다음 날 타각으로 끝난다.
  const lead = shiftDay(from, -1);
  const start = dayBounds(lead).start,
    end = dayBounds(shiftDay(to, 1)).end;
  const schedule = await tx
    .select()
    .from(plans)
    .where(
      and(
        eq(plans.employeeId, target.id),
        eq(plans.orgId, target.orgId),
        lte(plans.startDate, to),
        gte(plans.endDate, lead),
      ),
    )
    .orderBy(asc(plans.startDate));
  const calendar = new Map(
    (await loadWorkCalendar(tx, target.orgId, lead, to)).map(
      ({ date, kind, name }) => [date, { kind, name }] as const,
    ),
  );
  const regimePlans = await listRegimePlans(tx, {
    employeeId: target.id,
    orgId: target.orgId,
    from: lead,
    to,
  });
  const closures = await tx
    .select()
    .from(closes)
    .where(
      and(
        eq(closes.employeeId, target.id),
        eq(closes.orgId, target.orgId),
        gte(closes.month, lead.slice(0, 7)),
        lte(closes.month, to.slice(0, 7)),
      ),
    );
  const fixed = new Map(
    closures.flatMap((c) => c.days.map((d) => [d.date, d] as const)),
  );
  const monthLead = shiftDay(monthFirst, -1);
  const allCorrections = await tx
    .select({
      id: fixes.id,
      day: fixes.day,
      reason: fixes.reason,
      entries: fixes.entries,
      status: fixes.status,
    })
    .from(fixes)
    .where(
      and(
        eq(fixes.employeeId, target.id),
        eq(fixes.orgId, target.orgId),
        gte(fixes.day, monthLead),
        lte(fixes.day, monthLast),
      ),
    )
    .orderBy(desc(fixes.requestedAt));
  const corrections = allCorrections.filter((c) => c.day >= monthFirst);
  const [before] = await tx
    .select()
    .from(punches)
    .where(and(eq(punches.employeeId, target.id), lt(punches.at, start)))
    .orderBy(desc(punches.at), desc(punches.seq))
    .limit(1);
  const history = await tx
    .select()
    .from(punches)
    .where(
      and(
        eq(punches.employeeId, target.id),
        gte(punches.at, start),
        lt(punches.at, end),
        lte(punches.at, now),
      ),
    )
    .orderBy(asc(punches.at), asc(punches.seq));
  const leaves = await getSettlementLeaves(
    tx,
    target.id,
    target.orgId,
    lead,
    to,
  );
  const schedules = new Map<
    string,
    { plan: Plan | null; assigned?: RegimePlan; mark?: WorkCalendarMark }
  >();
  for (let day = lead; day <= to; day = shiftDay(day, 1)) {
    const isEmployed =
      day >= target.hireDate && (!target.retiredOn || day <= target.retiredOn);
    const dayPlan =
      (isEmployed
        ? schedule.find((p) => p.startDate <= day && day <= p.endDate)?.plan
        : null) ?? null;
    const assigned = isEmployed ? regimePlans.get(day) : undefined;
    const mark = assigned ? undefined : calendar.get(day);
    schedules.set(day, {
      plan: assigned ? assigned.plan : effectiveWorkPlan(dayPlan, day, mark),
      assigned,
      mark,
    });
  }
  const overnight = (day: string) => isOvernight(schedules.get(day)?.plan);
  // 전 소속 구간은 현재 소속 집계의 경계로만 사용한다.
  const timelineOf = (r: (typeof history)[number]) => ({
    at: r.at.toISOString(),
    kind: r.orgId === target.orgId ? r.kind : ("OUT" as const),
    corrected: !!r.correctionId,
  });
  let prior: PunchKind | undefined =
    before?.orgId === target.orgId ? before.kind : undefined;
  let priorShift = before ? businessDate(before.at) : undefined;
  const owners = assignShiftDates(
    history.map(timelineOf),
    { kind: prior, date: priorShift },
    overnight,
  );
  const days: WorkDay[] = [];
  const archived = new Set<WorkDay>();
  let cursor = 0;
  for (let day = lead; day <= to; day = shiftDay(day, 1)) {
    const rows: typeof history = [];
    while (cursor < history.length && owners[cursor] === day)
      rows.push(history[cursor++]);
    const { plan, assigned, mark } = schedules.get(day)!;
    const timeline = rows.map(timelineOf);
    // 전날 익일 근무가 아직 열려 있으면 전날의 미확정으로만 본다.
    const carried =
      stateAfter(prior) !== "off" &&
      priorShift === shiftDay(day, -1) &&
      overnight(priorShift)
        ? undefined
        : prior;
    const d = compareDay(
      day,
      plan,
      timeline,
      carried,
      now,
      assigned
        ? {
            assignmentId: assigned.assignmentId,
            kind: assigned.kind,
            ...(assigned.standardDayMinutes
              ? { standardDayMinutes: assigned.standardDayMinutes }
              : {}),
          }
        : undefined,
    );
    if (mark) d.calendar = mark;
    if (rows.some((r) => r.orgId !== target.orgId)) {
      d.events = timeline.filter((_, i) => rows[i].orgId === target.orgId);
      d.first = d.events.find((e) => e.kind === "IN")?.at ?? null;
      d.last = d.events.filter((e) => e.kind === "OUT").at(-1)?.at ?? null;
      d.status =
        d.events.length || d.workedMs || d.scheduled
          ? "review"
          : plan || assigned
            ? "rest"
            : "unassigned";
    }
    if (rows.length) {
      prior = timeline.at(-1)!.kind;
      priorShift = day;
    }
    reflectApprovedLeave(
      d,
      leaves
        .filter((leave) => leave.date === day && leave.status === "APPROVED")
        .flatMap((leave) => leave.segments),
    );
    const kept = fixed.get(day);
    if (kept) archived.add(kept);
    days.push(kept ?? d);
  }
  applyCalendarDays(days, (day) => archived.has(day));
  const monthlyDays = days.filter((d) => d.date.startsWith(month)),
    week = days.filter((d) => weekFirst <= d.date && d.date <= weekLast);
  const closed = closures.find((c) => c.month === month);
  const monthly = totals(monthlyDays),
    pending = corrections.some(
      (c) => c.status === "pending" && c.day.startsWith(month),
    );
  // 전월 말일의 익일 근무가 끝나지 않았거나 정정 중이면 이번 달 달력 시간이 정해지지 않았다.
  const spill = days.find((d) => d.date === monthLead);
  const spillOpen =
    !!spill &&
    isOvernight(spill.plan) &&
    (spill.status === "open" ||
      allCorrections.some(
        (c) => c.day === monthLead && c.status === "pending",
      ));
  const version = createHash("sha256")
    .update(JSON.stringify(monthlyDays))
    .digest("hex");
  return {
    employeeNo: target.employeeNo,
    name: target.name,
    date,
    today: businessDate(now),
    week,
    weekly: totals(week),
    month: monthlyDays,
    monthly,
    plans: schedule
      .filter((p) => !target.retiredOn || p.startDate <= target.retiredOn)
      .map((p) =>
        target.retiredOn && p.endDate > target.retiredOn
          ? {
              ...p.plan,
              to: target.retiredOn,
              daysOff: p.plan.daysOff.filter((day) => day <= target.retiredOn!),
            }
          : p.plan,
      ),
    corrections,
    closedAt: closed?.closedAt.toISOString() ?? null,
    version: closed?.version ?? version,
    canClose:
      !closed &&
      !pending &&
      !spillOpen &&
      !leaves.some(
        (leave) => leave.status === "PENDING" && leave.date.startsWith(month),
      ) &&
      monthly.issues === 0 &&
      monthlyDays.some((d) => d.scheduled || d.regime) &&
      monthLast < businessDate(now),
    self,
  };
}
export function readWork(
  ctx: ExecutionContext,
  employeeNo: string | null,
  date: string | null,
) {
  return db.transaction(
    async (tx) => {
      const { target, self } = await subject(tx, ctx, employeeNo);
      const now = await serverTime(tx);
      return sheet(
        tx,
        target,
        workDate.parse(date ?? businessDate(now)),
        now,
        self,
      );
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
async function ensureUnlocked(tx: Tx, p: Person, from: string, to = from) {
  const [closed] = await tx
    .select({ month: closes.month })
    .from(closes)
    .where(
      and(
        eq(closes.employeeId, p.id),
        eq(closes.orgId, p.orgId),
        gte(closes.month, from.slice(0, 7)),
        lte(closes.month, to.slice(0, 7)),
      ),
    )
    .limit(1);
  if (closed) throw conflict("이미 마감된 월입니다.", "WORK_CONFLICT");
  if (await hasRegimeSettlement(tx, p.id, from, to))
    throw conflict("근무제 정산이 확정된 기간입니다.", "WORK_CONFLICT");
}
// 익일 퇴근 근무일은 다음 날까지 같은 교대이므로 두 달력월의 마감을 모두 확인한다.
async function shiftLastDay(tx: Tx, p: Person, day: string) {
  const { plan } = await readEffectiveWorkSchedule(tx, p.id, p.orgId, day);
  return isOvernight(plan) ? shiftDay(day, 1) : day;
}
async function supplement(
  tx: Tx,
  target: Person,
  day: string,
  entries: ExtraPunch[],
  now: Date,
) {
  const { plan, regime } = await readEffectiveWorkSchedule(
    tx,
    target.id,
    target.orgId,
    day,
  );
  const overnight = isOvernight(plan);
  if (!overnight && entries.some((e) => e.dayOffset === 1))
    throw invalid(
      "익일 퇴근 근무표가 있는 근무일만 익일 타각을 입력할 수 있습니다.",
    );
  const { start } = dayBounds(day),
    { end } = dayBounds(overnight ? shiftDay(day, 1) : day);
  const [previous] = await tx
    .select()
    .from(punches)
    .where(and(eq(punches.employeeId, target.id), lt(punches.at, start)))
    .orderBy(desc(punches.at), desc(punches.seq))
    .limit(1);
  const rows = await tx
    .select()
    .from(punches)
    .where(
      and(
        eq(punches.employeeId, target.id),
        gte(punches.at, start),
        lt(punches.at, end),
      ),
    )
    .orderBy(asc(punches.at), asc(punches.seq));
  if (
    rows.some((r) => r.orgId !== target.orgId) ||
    (previous &&
      previous.orgId !== target.orgId &&
      stateAfter(previous.kind) !== "off")
  )
    throw invalid("소속 변경일의 정정은 처리할 수 없습니다.");
  if (!plan && !regime && !rows.length)
    throw invalid("근무표 또는 원래 타각이 있는 날짜를 선택하세요.");
  const merged = rows.map((r) => ({
    at: r.at,
    kind: r.kind,
    id: r.requestId,
    added: false,
  }));
  for (const entry of entries) {
    const at = new Date(
      shiftDay(day, entry.dayOffset ?? 0) +
        "T" +
        entry.time +
        ":00" +
        businessUtcOffset,
    );
    if (at > now || merged.some((r) => +r.at === +at))
      throw invalid("미래 시각 또는 중복된 타각입니다.");
    merged.push({ at, kind: entry.kind, id: randomUUID(), added: true });
  }
  merged.sort((a, b) => +a.at - +b.at);
  let last = previous?.kind,
    previousId = previous?.requestId ?? null;
  const additions = [];
  for (const e of merged) {
    if (!nextPunches[stateAfter(last)].includes(e.kind))
      throw conflict(
        "기존 기록과 정정 시각의 순서를 확인하세요.",
        "WORK_CONFLICT",
      );
    if (e.added)
      additions.push({ at: e.at, kind: e.kind, requestId: e.id, previousId });
    last = e.kind;
    previousId = e.id;
  }
  const [next] = await tx
    .select({ kind: punches.kind })
    .from(punches)
    .where(and(eq(punches.employeeId, target.id), gte(punches.at, end)))
    .orderBy(asc(punches.at), asc(punches.seq))
    .limit(1);
  if (next && !nextPunches[stateAfter(last)].includes(next.kind))
    throw conflict("다음 근무 기록과 연결되지 않습니다.", "WORK_CONFLICT");
  if (+end <= +now && stateAfter(last) !== "off" && !next)
    throw conflict("지난 근무일의 퇴근 시각도 입력하세요.", "WORK_CONFLICT");
  // 추가 타각이 다른 근무일의 교대로 귀속되면 원장과 근무일 집계가 어긋난다.
  const yesterday = shiftDay(day, -1);
  const overnightBefore = isOvernight(
    (await readEffectiveWorkSchedule(tx, target.id, target.orgId, yesterday))
      .plan,
  );
  const owners = assignShiftDates(
    merged.map((e) => ({ at: e.at.toISOString(), kind: e.kind })),
    {
      kind: previous?.kind,
      date: previous ? businessDate(previous.at) : undefined,
    },
    (date) =>
      date === day ? overnight : date === yesterday && overnightBefore,
  );
  if (merged.some((e, i) => e.added && owners[i] !== day))
    throw invalid(
      "다른 근무일의 교대에 속한 타각입니다. 출근한 근무일로 신청하세요.",
    );
  return additions;
}
export async function changeWork(ctx: ExecutionContext, input: unknown) {
  const cmd = workCommand.parse(input);
  return db.transaction(async (tx) => {
    const { target, actorId, self } = await subject(
      tx,
      ctx,
      cmd.type === "request" ? null : cmd.employeeNo,
      true,
    );
    const now = await serverTime(tx);
    let auditId = target.id;
    if (cmd.type === "assign") {
      const p = cmd.plan;
      p.weekdays.sort((a, b) => a - b);
      const [same] = await tx.select().from(plans).where(eq(plans.id, cmd.id));
      if (same) {
        if (
          same.employeeId === target.id &&
          same.assignedBy === actorId &&
          same.startDate === p.from &&
          same.endDate === p.to &&
          Object.entries(p).every(
            ([k, v]) =>
              JSON.stringify(same.plan[k as keyof typeof p]) ===
              JSON.stringify(v),
          )
        )
          return { ok: true };
        throw conflict("요청 ID가 이미 사용되었습니다.", "WORK_CONFLICT");
      }
      if (p.from < target.hireDate)
        throw invalid("입사일 이후 기간을 선택하세요.");
      if (target.retiredOn && p.to > target.retiredOn)
        throw invalid("퇴직일 이후 근무표는 등록할 수 없습니다.");
      await ensureUnlocked(
        tx,
        target,
        p.from,
        isOvernight(p) ? shiftDay(p.to, 1) : p.to,
      );
      const neighbors = await tx
        .select({
          startDate: plans.startDate,
          endDate: plans.endDate,
          plan: plans.plan,
        })
        .from(plans)
        .where(
          and(
            eq(plans.employeeId, target.id),
            eq(plans.orgId, target.orgId),
            or(
              eq(plans.endDate, shiftDay(p.from, -1)),
              eq(plans.startDate, shiftDay(p.to, 1)),
            ),
          ),
        );
      // 요일과 휴무일을 따지지 않고 앞뒤 근무표의 시각만으로 보수적으로 판정한다.
      if (
        neighbors.some((n) =>
          n.startDate > p.to
            ? isOvernight(p) && planClock(p.end) > planClock(n.plan.start)
            : isOvernight(n.plan) && planClock(n.plan.end) > planClock(p.start),
        )
      )
        throw conflict(
          "앞뒤 근무표의 익일 퇴근 시각과 출근 시각이 겹칩니다.",
          "WORK_CONFLICT",
        );
      const [assigned] = await tx
        .select({ id: workRegimeAssignments.id })
        .from(workRegimeAssignments)
        .where(
          and(
            eq(workRegimeAssignments.employeeId, target.id),
            lte(workRegimeAssignments.from, p.to),
            gte(workRegimeAssignments.to, p.from),
          ),
        )
        .limit(1);
      if (assigned)
        throw conflict(
          "배정된 근무제와 기본 근무표 기간이 겹칩니다.",
          "WORK_CONFLICT",
        );
      const [overlap] = await tx
        .select({ id: plans.id })
        .from(plans)
        .where(
          and(
            eq(plans.employeeId, target.id),
            eq(plans.orgId, target.orgId),
            lte(plans.startDate, p.to),
            gte(plans.endDate, p.from),
          ),
        )
        .limit(1);
      if (overlap)
        throw conflict(
          "이미 배정된 근무표와 기간이 겹칩니다.",
          "WORK_CONFLICT",
        );
      await tx.insert(plans).values({
        id: cmd.id,
        employeeId: target.id,
        orgId: target.orgId,
        startDate: p.from,
        endDate: p.to,
        plan: p,
        assignedBy: actorId,
      });
      auditId = cmd.id;
    } else if (cmd.type === "request") {
      const [same] = await tx.select().from(fixes).where(eq(fixes.id, cmd.id));
      if (same) {
        if (
          same.employeeId === target.id &&
          same.requestedBy === actorId &&
          same.day === cmd.day &&
          same.reason === cmd.reason &&
          same.entries.length === cmd.entries.length &&
          same.entries.every(
            (e, i) =>
              e.kind === cmd.entries[i].kind &&
              e.time === cmd.entries[i].time &&
              (e.dayOffset ?? 0) === (cmd.entries[i].dayOffset ?? 0),
          )
        )
          return { ok: true };
        throw conflict("요청 ID가 이미 사용되었습니다.", "WORK_CONFLICT");
      }
      if (
        cmd.day > businessDate(now) ||
        cmd.day < target.hireDate ||
        (target.retiredOn && cmd.day > target.retiredOn)
      )
        throw invalid("정정 가능한 근무일을 선택하세요.");
      await ensureUnlocked(
        tx,
        target,
        cmd.day,
        await shiftLastDay(tx, target, cmd.day),
      );
      const [pending] = await tx
        .select({ id: fixes.id })
        .from(fixes)
        .where(
          and(
            eq(fixes.employeeId, target.id),
            eq(fixes.day, cmd.day),
            eq(fixes.status, "pending"),
          ),
        )
        .limit(1);
      if (pending)
        throw conflict("같은 날의 정정 신청이 대기 중입니다.", "WORK_CONFLICT");
      await supplement(tx, target, cmd.day, cmd.entries, now);
      await tx.insert(fixes).values({
        id: cmd.id,
        employeeId: target.id,
        orgId: target.orgId,
        requestedBy: actorId,
        day: cmd.day,
        reason: cmd.reason,
        entries: cmd.entries,
      });
      auditId = cmd.id;
    } else if (cmd.type === "decide") {
      const [fix] = await tx
        .select()
        .from(fixes)
        .where(
          and(
            eq(fixes.id, cmd.id),
            eq(fixes.orgId, target.orgId),
            eq(fixes.employeeId, target.id),
          ),
        )
        .for("update");
      if (!fix) throw notFound("정정 신청을 찾을 수 없습니다.");
      if (self || fix.requestedBy === actorId)
        throw forbidden("본인의 정정 신청을 처리할 수 없습니다.");
      const status = cmd.approve ? "approved" : "rejected";
      if (fix.status !== "pending") {
        if (fix.status === status && fix.decidedBy === actorId)
          return { ok: true };
        throw conflict("이미 처리된 정정 신청입니다.", "WORK_CONFLICT");
      }
      await ensureUnlocked(
        tx,
        target,
        fix.day,
        await shiftLastDay(tx, target, fix.day),
      );
      if (cmd.approve) {
        if (target.retiredOn && fix.day > target.retiredOn)
          throw invalid("퇴직일 이후 타각 정정을 승인할 수 없습니다.");
        const additions = await supplement(
          tx,
          target,
          fix.day,
          fix.entries,
          now,
        );
        await tx.insert(punches).values(
          additions.map((e) => ({
            ...e,
            orgId: target.orgId,
            employeeId: target.id,
            actorId,
            correctionId: fix.id,
          })),
        );
      }
      await tx
        .update(fixes)
        .set({ status, decidedBy: actorId, decidedAt: now })
        .where(eq(fixes.id, fix.id));
      auditId = fix.id;
    } else {
      const date = workDate.parse(cmd.month + "-01");
      await lockWorkCalendar(tx, target.orgId);
      const result = await sheet(tx, target, date, now, self);
      if (result.version !== cmd.version)
        throw conflict(
          "집계가 변경되었습니다. 다시 조회하세요.",
          "WORK_CONFLICT",
        );
      if (result.closedAt) return { ok: true };
      if (!result.canClose)
        throw conflict(
          "종료된 월의 근무표와 미확정 기록을 확인하세요.",
          "WORK_CONFLICT",
        );
      await tx.insert(closes).values({
        employeeId: target.id,
        orgId: target.orgId,
        month: cmd.month,
        days: result.month,
        version: result.version,
        closedBy: actorId,
        closedAt: now,
      });
    }
    await tx.insert(auditEvents).values({
      actorId,
      correlationId: ctx.correlationId,
      action: "attendance." + cmd.type,
      outcome: "SUCCESS",
      source: "web",
      subjectIds: [target.id, auditId],
    });
    return { ok: true };
  });
}
