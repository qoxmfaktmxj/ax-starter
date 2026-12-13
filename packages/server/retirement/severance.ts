import { likeContains } from "../../core/search";
import {
  and,
  count,
  desc,
  eq,
  gte,
  ilike,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import {
  severanceCommand,
  type SeveranceDraftEvidence,
  type SeveranceStoredDraft,
  type SeveranceWorkspace,
} from "../../contracts/severance-workspace";
import type { ExecutionContext } from "../../core/authz";
import {
  calculateSeverance,
  deriveSeveranceWindow,
} from "../../core/severance";
import {
  approvalActor,
  approvalWrite,
  command,
  digest,
  has,
  type ApprovalTx,
} from "../approvals/service";
import { serverTime } from "../attendance/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { appUsers, employees } from "../db/schema";
import { requireManager } from "../payroll/access";
import { payrollRuns } from "../payroll/tables";
import { settleSeverance } from "./severance-settlement";
import { severanceCases } from "./severance-tables";
import { retirementCases } from "./tables";
import { conflict, forbidden, invalid, notFound } from "../errors";

const denied = () => forbidden("전사 퇴직 처리와 급여 관리 권한이 필요합니다.");
const missing = () => notFound("확정된 퇴직 처리 건을 찾을 수 없습니다.");

function authorize(
  ctx: ExecutionContext,
  actor: typeof appUsers.$inferSelect,
  write = false,
) {
  if (
    ctx.dataScope !== "ALL" ||
    actor.dataScope !== "ALL" ||
    !has(ctx, actor, "retirement.manage")
  )
    throw denied();
  requireManager(ctx, actor, write);
}

async function employment(tx: ApprovalTx, caseId: string, write = false) {
  const query = tx
    .select({
      id: retirementCases.id,
      employeeId: retirementCases.employeeId,
      retiredOn: retirementCases.date,
      rowVersion: retirementCases.rowVersion,
    })
    .from(retirementCases)
    .where(
      and(
        eq(retirementCases.id, caseId),
        eq(retirementCases.status, "CONFIRMED"),
      ),
    );
  const [retirement] = await (write ? query.for("share") : query);
  if (!retirement) throw missing();
  const personQuery = tx
    .select({
      id: employees.id,
      hireDate: employees.hireDate,
      retiredOn: employees.retiredOn,
      status: employees.status,
    })
    .from(employees)
    .where(
      and(eq(employees.id, retirement.employeeId), isNull(employees.deletedAt)),
    );
  const [person] = await (write ? personQuery.for("update") : personQuery);
  if (
    !person ||
    person.status !== "RETIRED" ||
    person.retiredOn !== retirement.retiredOn
  )
    throw conflict(
      "퇴직 처리와 사원 원장의 퇴직일을 다시 확인하세요.",
      "SEVERANCE_CONFLICT",
    );
  return { retirement, person };
}

async function origins(
  tx: ApprovalTx,
  employeeId: string,
  window: ReturnType<typeof deriveSeveranceWindow>,
) {
  if (!window) return [];
  const rows = await tx
    .select({
      id: payrollRuns.id,
      month: payrollRuns.month,
      rowVersion: payrollRuns.rowVersion,
      finalizedAt: payrollRuns.finalizedAt,
      gross: sql<string>`${payrollRuns.snapshot}->>'gross'`,
    })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.employeeId, employeeId),
        isNotNull(payrollRuns.finalizedAt),
        gte(payrollRuns.month, window.periodStart.slice(0, 7)),
        lte(payrollRuns.month, window.periodEnd.slice(0, 7)),
      ),
    )
    .orderBy(payrollRuns.month);
  return rows.map(({ finalizedAt, ...row }) => ({
    ...row,
    finalizedAt: finalizedAt!.toISOString(),
  }));
}

function publicOrigins(rows: Awaited<ReturnType<typeof origins>>) {
  return rows.map(({ id, month, gross, finalizedAt }) => ({
    id,
    month,
    gross,
    finalizedAt,
  }));
}

function calculateDraft(
  item: Awaited<ReturnType<typeof employment>>,
  evidence: SeveranceDraftEvidence,
  payroll: Awaited<ReturnType<typeof origins>>,
): SeveranceStoredDraft {
  const { retirement, person } = item;
  const byId = new Map(payroll.map((row) => [row.id, row]));
  const used = new Set<string>();
  const evidenceRefs = new Set<string>();
  function claim(reference: string) {
    const key = reference.normalize("NFKC").toLocaleLowerCase("ko-KR");
    if (evidenceRefs.has(key))
      throw invalid(
        "임금과 안분 항목의 같은 원천 근거를 중복 사용할 수 없습니다.",
      );
    evidenceRefs.add(key);
  }
  const wagePeriods = evidence.wagePeriods.map((row) => {
    const { from, to, amount, evidenceRef } = row;
    claim(evidenceRef);
    if (row.source === "DIRECT") return { from, to, amount, evidenceRef };
    const source = byId.get(row.payrollRunId);
    if (
      !source ||
      !/^[0-9]+$/.test(source.gross) ||
      from.slice(0, 7) !== source.month ||
      to.slice(0, 7) !== source.month
    )
      throw invalid("해당 사원의 확정 급여와 같은 귀속 월을 선택하세요.");
    if (used.has(source.id))
      throw invalid("같은 확정 급여를 중복 사용할 수 없습니다.");
    if (BigInt(amount) > BigInt(source.gross))
      throw invalid(
        "안분한 임금은 원천 확정 급여의 총지급액을 초과할 수 없습니다.",
      );
    used.add(source.id);
    if (row.unpaidWage) claim(row.unpaidWage.evidenceRef);
    return {
      from,
      to,
      evidenceRef,
      amount: (
        BigInt(amount) + BigInt(row.unpaidWage?.amount ?? "0")
      ).toString(),
    };
  });
  if (evidence.bonus && BigInt(evidence.bonus.amount) > 0n)
    claim(evidence.bonus.evidenceRef);
  if (
    evidence.annualLeaveAllowance &&
    BigInt(evidence.annualLeaveAllowance.amount) > 0n
  )
    claim(evidence.annualLeaveAllowance.evidenceRef);
  const result = calculateSeverance({
    hireDate: person.hireDate,
    lastEmploymentDate: retirement.retiredOn,
    evidence: { ...evidence, wagePeriods },
  });
  return {
    evidence,
    result,
    hireDate: person.hireDate,
    retiredOn: retirement.retiredOn,
    sourceVersion: digest({
      retirement,
      person,
      payroll,
      result,
      serviceExclusions: evidence.serviceExclusions?.map((row) =>
        Object.entries(row).sort(([left], [right]) =>
          left.localeCompare(right),
        ),
      ),
    }),
    payrollOrigins: publicOrigins(payroll),
  };
}

export async function readSeverance(
  ctx: ExecutionContext,
  caseId: string | null,
  filter: { q?: string | null; page?: string | null } = {},
): Promise<SeveranceWorkspace> {
  if (caseId && !z.uuid().safeParse(caseId).success) throw missing();
  const query = z
    .string()
    .trim()
    .max(80)
    .safeParse(filter.q ?? "");
  const requested = filter.page ?? "1";
  const pageNumber = Number(requested);
  if (
    !query.success ||
    !/^[1-9]\d*$/.test(requested) ||
    !Number.isSafeInteger(pageNumber)
  )
    throw invalid("사번/이름 검색어와 페이지 번호를 확인하세요.");
  const pageSize = 25;
  return db.transaction(
    async (tx) => {
      authorize(ctx, await approvalActor(tx, ctx));
      const confirmed = eq(retirementCases.status, "CONFIRMED");
      const term = likeContains(query.data);
      const where = and(
        confirmed,
        query.data
          ? or(
              ilike(retirementCases.employeeNo, term),
              ilike(retirementCases.employeeName, term),
            )
          : undefined,
      );
      const [{ total }] = await tx
        .select({ total: count() })
        .from(retirementCases)
        .where(where);
      const page = Math.min(
        pageNumber,
        Math.max(1, Math.ceil(total / pageSize)),
      );
      const identifiers = {
        id: retirementCases.id,
        employeeNo: retirementCases.employeeNo,
        employeeName: retirementCases.employeeName,
        orgName: retirementCases.orgName,
        retiredOn: retirementCases.date,
      };
      const cases = await tx
        .select(identifiers)
        .from(retirementCases)
        .where(where)
        .orderBy(desc(retirementCases.date), desc(retirementCases.id))
        .limit(pageSize)
        .offset((page - 1) * pageSize);
      const listing = {
        cases,
        page,
        pageSize,
        total,
        hasNext: page * pageSize < total,
      };
      if (!caseId) return { ...listing, detail: null };
      const [selected] = await tx
        .select(identifiers)
        .from(retirementCases)
        .where(and(confirmed, eq(retirementCases.id, caseId)));
      if (!selected) throw missing();
      const [draft] = await tx
        .select()
        .from(severanceCases)
        .where(eq(severanceCases.caseId, caseId));
      const item = draft?.finalizedAt ? null : await employment(tx, caseId);
      const retiredOn = item?.retirement.retiredOn ?? draft.snapshot.retiredOn;
      const hireDate = item?.person.hireDate ?? draft.snapshot.hireDate;
      const window = item
        ? deriveSeveranceWindow(retiredOn)
        : draft.snapshot.result.periodStart && draft.snapshot.result.periodEnd
          ? {
              periodStart: draft.snapshot.result.periodStart,
              periodEnd: draft.snapshot.result.periodEnd,
            }
          : null;
      const payroll = item
        ? publicOrigins(
            await origins(tx, item.person.id, deriveSeveranceWindow(retiredOn)),
          )
        : draft.snapshot.payrollOrigins;
      return {
        ...listing,
        detail: {
          caseId,
          employeeNo: selected.employeeNo,
          employeeName: selected.employeeName,
          orgName: selected.orgName,
          retiredOn,
          hireDate,
          window,
          payroll,
          draft: draft
            ? {
                id: draft.id,
                rowVersion: draft.rowVersion,
                evidence: draft.snapshot.evidence,
                result: draft.snapshot.result,
                finalizedAt: draft.finalizedAt?.toISOString() ?? null,
                settlement: draft.settlement,
              }
            : null,
        },
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export async function changeSeverance(ctx: ExecutionContext, raw: unknown) {
  const parsed = severanceCommand.safeParse(raw);
  if (!parsed.success)
    throw invalid("퇴직금 대상, 산정 기준과 증빙 입력을 확인하세요.");
  const input = parsed.data;
  const operation = "severance." + input.action;
  return approvalWrite(ctx, operation, async (tx, actor) => {
    authorize(ctx, actor, true);
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        if (input.action === "settle")
          return settleSeverance(tx, ctx, actor, input);
        const item = await employment(tx, input.caseId, true);
        const [draft] = await tx
          .select()
          .from(severanceCases)
          .where(eq(severanceCases.caseId, input.caseId))
          .for("update");
        if (draft?.finalizedAt)
          throw conflict(
            "이미 확정한 퇴직금은 변경할 수 없습니다.",
            "SEVERANCE_CONFLICT",
          );
        if ((draft?.rowVersion ?? null) !== input.rowVersion)
          throw conflict(
            "퇴직금 초안이 변경되었습니다. 다시 조회하세요.",
            "SEVERANCE_CONFLICT",
          );
        const payroll = await origins(
          tx,
          item.person.id,
          deriveSeveranceWindow(item.retirement.retiredOn),
        );
        const now = await serverTime(tx);
        if (input.action === "finalize") {
          if (!draft || draft.snapshot.result.status !== "CALCULATED")
            throw invalid("산정 조건과 근거를 확인하고 계산을 완료하세요.");
          let latest: SeveranceStoredDraft;
          try {
            latest = calculateDraft(item, draft.snapshot.evidence, payroll);
          } catch (error) {
            if (error instanceof ApiError && error.status === 422)
              throw conflict(
                "퇴직금 원천이 변경되었습니다. 다시 산정하세요.",
                "SEVERANCE_CONFLICT",
              );
            throw error;
          }
          if (latest.sourceVersion !== draft.snapshot.sourceVersion)
            throw conflict(
              "퇴직금 원천이 변경되었습니다. 다시 산정하세요.",
              "SEVERANCE_CONFLICT",
            );
          await tx
            .update(severanceCases)
            .set({
              finalizedBy: actor.id,
              finalizedAt: now,
              rowVersion: draft.rowVersion + 1,
            })
            .where(eq(severanceCases.id, draft.id));
          return { id: draft.id, rowVersion: draft.rowVersion + 1 };
        }
        const snapshot = calculateDraft(item, input.evidence, payroll);
        if (!draft) {
          const [saved] = await tx
            .insert(severanceCases)
            .values({
              caseId: input.caseId,
              employeeId: item.person.id,
              snapshot,
              updatedBy: actor.id,
              updatedAt: now,
            })
            .onConflictDoNothing()
            .returning({
              id: severanceCases.id,
              rowVersion: severanceCases.rowVersion,
            });
          if (!saved)
            throw conflict(
              "해당 근로자의 퇴직금 초안이 이미 있습니다.",
              "SEVERANCE_CONFLICT",
            );
          return saved;
        }
        const [saved] = await tx
          .update(severanceCases)
          .set({
            snapshot,
            updatedBy: actor.id,
            updatedAt: now,
            rowVersion: draft.rowVersion + 1,
          })
          .where(eq(severanceCases.id, draft.id))
          .returning({
            id: severanceCases.id,
            rowVersion: severanceCases.rowVersion,
          });
        return saved;
      },
      input.action === "settle"
        ? ["settlement", "journalId", "settledBy", "settledAt", "rowVersion"]
        : input.action === "finalize"
          ? ["finalizedBy", "finalizedAt", "rowVersion"]
          : ["snapshot", "rowVersion"],
    );
  });
}
