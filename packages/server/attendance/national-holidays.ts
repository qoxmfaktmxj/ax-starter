import { and, eq, gte, inArray, isNotNull, like, lte } from "drizzle-orm";
import {
  nationalHolidayCommand,
  nationalHolidayQuery,
  nationalHolidayStatuses,
  type NationalHoliday,
  type NationalHolidayBlock,
  type NationalHolidayPreview,
  type NationalHolidayResult,
} from "../../contracts/national-holidays";
import type { ExecutionContext } from "../../core/authz";
import {
  classifyNationalHolidays,
  nationalHolidayDataset,
  nationalHolidays,
} from "../../core/national-holidays";
import {
  approvalActor,
  approvalWrite,
  command,
  digest,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  dayWorkClosures,
  organizations,
  payrollRuns,
  type appUsers,
} from "../db/schema";
import { leaveRequests } from "../leave/tables";
import { access } from "./calendar";
import { workCalendarDays } from "./calendar-tables";
import { lockWorkCalendar } from "./schedule";

const operation = "attendance.calendar.national";
const missing = () =>
  new ApiError(404, "NOT_FOUND", "관리할 조직을 찾을 수 없습니다.");
const conflict = (message: string) =>
  new ApiError(409, "WORK_CONFLICT", message);
type Org = { id: string; name: string };

function yearData(year: number) {
  const data = nationalHolidays(year);
  if (!data)
    throw new ApiError(
      422,
      "VALIDATION",
      "해당 연도의 국가 공휴일 데이터가 없습니다.",
    );
  return data;
}

async function targets(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  actor: typeof appUsers.$inferSelect,
  orgId: string | null | undefined,
) {
  const scope = access(ctx, actor);
  if (orgId && !scope.all && orgId !== scope.orgId) throw missing();
  const scopeOrgs: Org[] = await tx
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .where(
      !scope.all && scope.orgId ? eq(organizations.id, scope.orgId) : undefined,
    )
    .orderBy(organizations.code);
  const orgs = orgId ? scopeOrgs.filter((org) => org.id === orgId) : scopeOrgs;
  if (orgId && !orgs.length) throw missing();
  return { scopeOrgs, orgs };
}

// 명시 항목, 근태 마감, 급여 확정, 휴가 신청을 같은 트랜잭션에서 읽어 분류한다.
async function classify(
  tx: ApprovalTx,
  orgs: Org[],
  year: number,
  holidays: NationalHoliday[],
) {
  const ids = orgs.map((org) => org.id);
  const counts = Object.fromEntries(
    nationalHolidayStatuses.map((status) => [status, 0]),
  ) as NationalHolidayPreview["counts"];
  if (!ids.length) return { rows: [], counts };
  const months = String(year) + "-%";
  const [marks, closures, payrolls, leaves] = await Promise.all([
    tx
      .select({
        orgId: workCalendarDays.orgId,
        date: workCalendarDays.date,
        kind: workCalendarDays.kind,
        name: workCalendarDays.name,
        source: workCalendarDays.source,
      })
      .from(workCalendarDays)
      .where(
        and(
          inArray(workCalendarDays.orgId, ids),
          gte(workCalendarDays.date, year + "-01-01"),
          lte(workCalendarDays.date, year + "-12-31"),
        ),
      ),
    tx
      .selectDistinct({
        orgId: dayWorkClosures.orgId,
        month: dayWorkClosures.month,
      })
      .from(dayWorkClosures)
      .where(
        and(
          inArray(dayWorkClosures.orgId, ids),
          like(dayWorkClosures.month, months),
        ),
      ),
    tx
      .selectDistinct({ orgId: payrollRuns.orgId, month: payrollRuns.month })
      .from(payrollRuns)
      .where(
        and(
          inArray(payrollRuns.orgId, ids),
          like(payrollRuns.month, months),
          isNotNull(payrollRuns.finalizedAt),
        ),
      ),
    holidays.length
      ? tx
          .selectDistinct({
            orgId: leaveRequests.orgId,
            date: leaveRequests.date,
          })
          .from(leaveRequests)
          .where(
            and(
              inArray(leaveRequests.orgId, ids),
              inArray(
                leaveRequests.date,
                holidays.map((h) => h.date),
              ),
              inArray(leaveRequests.status, ["PENDING", "APPROVED"]),
            ),
          )
      : [],
  ]);
  const key = (orgId: string, value: string) => orgId + "|" + value;
  const closed = new Set(closures.map((r) => key(r.orgId, r.month)));
  const paid = new Set(payrolls.map((r) => key(r.orgId, r.month)));
  const onLeave = new Set(leaves.map((r) => key(r.orgId, r.date)));
  const rows = orgs.flatMap((org) =>
    classifyNationalHolidays({
      holidays,
      marks: marks.filter((mark) => mark.orgId === org.id),
      blocks: (date) => {
        const reasons: NationalHolidayBlock[] = [];
        if (closed.has(key(org.id, date.slice(0, 7)))) reasons.push("CLOSED");
        if (paid.has(key(org.id, date.slice(0, 7)))) reasons.push("PAYROLL");
        if (onLeave.has(key(org.id, date))) reasons.push("LEAVE");
        return reasons;
      },
    }).map((row) => ({ orgId: org.id, orgName: org.name, ...row })),
  );
  for (const row of rows) counts[row.status] += 1;
  return { rows, counts };
}

const previewVersion = (year: number, rows: unknown) =>
  digest({ datasetVersion: nationalHolidayDataset.version, year, rows });

export function previewNationalHolidays(
  ctx: ExecutionContext,
  raw: unknown,
): Promise<NationalHolidayPreview> {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      const { year, orgId } = nationalHolidayQuery.parse(raw);
      const { scopeOrgs, orgs } = await targets(tx, ctx, actor, orgId);
      const data = yearData(year);
      const { rows, counts } = await classify(tx, orgs, year, data.holidays);
      return {
        datasetVersion: nationalHolidayDataset.version,
        year,
        years: Object.keys(nationalHolidayDataset.years).map(Number),
        gaps: data.gaps,
        orgId: orgId ?? null,
        organizations: scopeOrgs,
        rows,
        counts,
        version: previewVersion(year, rows),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export function applyNationalHolidays(
  ctx: ExecutionContext,
  raw: unknown,
): Promise<NationalHolidayResult> {
  const input = nationalHolidayCommand.parse(raw);
  return approvalWrite(ctx, operation, async (tx, actor) => {
    const { orgs } = await targets(tx, ctx, actor, input.orgId);
    const data = yearData(input.year);
    for (const id of orgs.map((org) => org.id).sort())
      await lockWorkCalendar(tx, id);
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        const datasetVersion = nationalHolidayDataset.version;
        if (input.datasetVersion !== datasetVersion)
          throw conflict(
            "국가 공휴일 데이터 버전이 바뀌었습니다. 다시 미리 보세요.",
          );
        const { rows, counts } = await classify(
          tx,
          orgs,
          input.year,
          data.holidays,
        );
        if (previewVersion(input.year, rows) !== input.version)
          throw conflict("미리 본 뒤 달력이 바뀌었습니다. 다시 미리 보세요.");
        const additions = rows.filter((row) => row.status === "ADD");
        const inserted = additions.length
          ? await tx
              .insert(workCalendarDays)
              .values(
                additions.map((row) => ({
                  orgId: row.orgId,
                  date: row.date,
                  kind: "HOLIDAY" as const,
                  name: row.name,
                  source: datasetVersion,
                  savedBy: actor.id,
                })),
              )
              .returning({ id: workCalendarDays.id })
          : [];
        return {
          id: input.requestId,
          datasetVersion,
          counts,
          markIds: inserted.map((row) => row.id),
        };
      },
      ["orgId", "date", "kind", "name", "source"],
    );
  });
}
