import { createHash } from "node:crypto";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  recruitmentQuery,
  type RecruitmentCommand,
  type RecruitmentOverview,
} from "../../contracts/recruiting";
import { businessDate, businessUtcOffset } from "../../core/time-zone";
import { can, policyForRole, type ExecutionContext } from "../../core/authz";
import { serverTime, type Tx } from "../attendance/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import {
  appUsers,
  auditEvents,
  commandResults,
  employees,
  organizations,
} from "../db/schema";
import { writeAudit } from "../employees/service";
import { recruitmentCandidates, recruitmentPostings } from "./tables";
import { conflict, forbidden, invalid, notFound } from "../errors";

const operation = "recruiting.change";
const pageSize = 25;
const denied = () => forbidden("채용과 입사를 관리할 권한이 없습니다.");

async function authorize(tx: Tx, ctx: ExecutionContext, write: boolean) {
  if (
    ctx.principal.kind !== "user" ||
    ctx.dataScope !== "ALL" ||
    !can(ctx, "recruiting.manage")
  )
    throw denied();
  const query = tx
    .select()
    .from(appUsers)
    .where(eq(appUsers.id, ctx.principal.actorId));
  const [actor] = await (write ? query.for("no key update") : query);
  if (
    !actor?.active ||
    actor.authzVersion !== ctx.principal.authzVersion ||
    actor.dataScope !== "ALL"
  )
    throw denied();
  const current = policyForRole(actor.roleCode);
  if (!current.permissions.has("recruiting.manage")) throw denied();
  return {
    actor,
    canHire:
      can(ctx, "emp.create") &&
      current.permissions.has("emp.create") &&
      ctx.fieldGrants.contact?.write === true &&
      current.fieldGrants.contact?.write === true,
  };
}

export async function getRecruiting(
  ctx: ExecutionContext,
  query: z.infer<typeof recruitmentQuery>,
): Promise<RecruitmentOverview> {
  return db.transaction(
    async (tx) => {
      const { canHire } = await authorize(tx, ctx, false);
      const postings = await tx
        .select({
          id: recruitmentPostings.id,
          code: recruitmentPostings.code,
          title: recruitmentPostings.title,
          position: recruitmentPostings.position,
          orgName: organizations.name,
          isOpen: recruitmentPostings.isOpen,
          rowVersion: recruitmentPostings.rowVersion,
        })
        .from(recruitmentPostings)
        .innerJoin(
          organizations,
          eq(organizations.id, recruitmentPostings.orgId),
        )
        .orderBy(
          desc(recruitmentPostings.isOpen),
          desc(recruitmentPostings.createdAt),
          asc(recruitmentPostings.code),
        );
      if (
        query.postingId &&
        !postings.some((posting) => posting.id === query.postingId)
      )
        throw notFound("채용공고를 찾을 수 없습니다.");
      const orgs = await tx
        .select({
          id: organizations.id,
          code: organizations.code,
          name: organizations.name,
        })
        .from(organizations)
        .orderBy(asc(organizations.code));
      const candidates = query.postingId
        ? await tx
            .select({
              id: recruitmentCandidates.id,
              name: recruitmentCandidates.name,
              email: recruitmentCandidates.email,
              stage: recruitmentCandidates.stage,
              employeeId: recruitmentCandidates.employeeId,
              employeeNo: employees.employeeNo,
              interviewAt: recruitmentCandidates.interviewAt,
              hireDate: recruitmentCandidates.hireDate,
              rowVersion: recruitmentCandidates.rowVersion,
            })
            .from(recruitmentCandidates)
            .leftJoin(
              employees,
              eq(employees.id, recruitmentCandidates.employeeId),
            )
            .where(eq(recruitmentCandidates.postingId, query.postingId))
            .orderBy(
              desc(recruitmentCandidates.createdAt),
              desc(recruitmentCandidates.id),
            )
            .limit(pageSize + 1)
            .offset((query.page - 1) * pageSize)
        : [];
      return {
        postings,
        canHire,
        organizations: orgs,
        today: businessDate(await serverTime(tx)),
        candidates: candidates.slice(0, pageSize).map((candidate) => ({
          ...candidate,
          interviewAt: candidate.interviewAt?.toISOString() ?? null,
        })),
        hasNextPage: candidates.length > pageSize,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function apply(tx: Tx, cmd: RecruitmentCommand, canHire: boolean) {
  if (cmd.action === "createPosting") {
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, cmd.orgId));
    if (!org) throw invalid("채용 조직을 다시 선택하세요.");
    const [posting] = await tx
      .insert(recruitmentPostings)
      .values({
        code: cmd.code,
        title: cmd.title,
        position: cmd.position,
        orgId: cmd.orgId,
      })
      .onConflictDoNothing()
      .returning({ id: recruitmentPostings.id });
    if (!posting)
      throw conflict(
        "이미 등록된 채용공고 코드입니다.",
        "RECRUITMENT_CONFLICT",
      );
    return {
      id: posting.id,
      subjectIds: [posting.id],
      fields: ["code", "title", "position", "orgId"],
    };
  }
  if (cmd.action === "closePosting" || cmd.action === "createCandidate") {
    const [posting] = await tx
      .select()
      .from(recruitmentPostings)
      .where(eq(recruitmentPostings.id, cmd.postingId))
      .for("update");
    if (!posting) throw notFound("채용공고를 찾을 수 없습니다.");
    if (!posting.isOpen)
      throw conflict("접수가 종료된 채용공고입니다.", "RECRUITMENT_CONFLICT");
    if (cmd.action === "closePosting") {
      if (posting.rowVersion !== cmd.rowVersion)
        throw conflict(
          "채용공고가 변경되었습니다. 다시 조회하세요.",
          "RECRUITMENT_CONFLICT",
        );
      await tx
        .update(recruitmentPostings)
        .set({ isOpen: false, rowVersion: posting.rowVersion + 1 })
        .where(eq(recruitmentPostings.id, posting.id));
      return { id: posting.id, subjectIds: [posting.id], fields: ["isOpen"] };
    }
    const [candidate] = await tx
      .insert(recruitmentCandidates)
      .values({
        postingId: posting.id,
        name: cmd.name,
        email: cmd.email,
      })
      .onConflictDoNothing()
      .returning({ id: recruitmentCandidates.id });
    if (!candidate)
      throw conflict(
        "이메일이 같은 지원자가 공고에 등록되어 있습니다.",
        "RECRUITMENT_CONFLICT",
      );
    return {
      id: candidate.id,
      subjectIds: [posting.id, candidate.id],
      fields: ["stage"],
    };
  }
  const [candidate] = await tx
    .select()
    .from(recruitmentCandidates)
    .where(eq(recruitmentCandidates.id, cmd.candidateId))
    .for("update");
  if (!candidate) throw notFound("지원자를 찾을 수 없습니다.");
  if (candidate.rowVersion !== cmd.rowVersion)
    throw conflict(
      "지원자 상태가 변경되었습니다. 다시 조회하세요.",
      "RECRUITMENT_CONFLICT",
    );
  const subjectIds = [candidate.id, candidate.postingId];
  const update: Partial<typeof recruitmentCandidates.$inferInsert> = {
    rowVersion: candidate.rowVersion + 1,
  };
  const fields = ["stage"];
  if (cmd.action === "scheduleInterview") {
    if (candidate.stage !== "APPLIED" && candidate.stage !== "INTERVIEW")
      throw conflict(
        "현재 단계에서는 면접 일시를 등록할 수 없습니다.",
        "RECRUITMENT_CONFLICT",
      );
    update.stage = "INTERVIEW";
    update.interviewAt = new Date(cmd.interviewAt + businessUtcOffset);
    fields.push("interviewAt");
  } else if (cmd.action === "pass") {
    if (
      candidate.stage !== "INTERVIEW" ||
      !candidate.interviewAt ||
      candidate.interviewAt > (await serverTime(tx))
    )
      throw conflict(
        "면접 일시가 지난 지원자만 합격 처리할 수 있습니다.",
        "RECRUITMENT_CONFLICT",
      );
    update.stage = "PASSED";
  } else if (cmd.action === "reject") {
    if (candidate.stage !== "INTERVIEW" && candidate.stage !== "APPLIED")
      throw conflict(
        "접수 또는 면접 단계의 지원자만 불합격 처리할 수 있습니다.",
        "RECRUITMENT_CONFLICT",
      );
    update.stage = "REJECTED";
  } else if (cmd.action === "hire") {
    if (!canHire) throw denied();
    if (candidate.stage !== "PASSED" || !candidate.interviewAt)
      throw conflict(
        "합격 지원자만 사원 원장에 등록할 수 있습니다.",
        "RECRUITMENT_CONFLICT",
      );
    const today = businessDate(await serverTime(tx));
    if (
      cmd.hireDate > today ||
      cmd.hireDate < businessDate(candidate.interviewAt)
    )
      throw invalid("면접일 이후부터 오늘까지의 입사일을 선택하세요.");
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${"recruiting:" + candidate.email}, 0))`,
    );
    const [duplicate] = await tx
      .select({ id: employees.id })
      .from(employees)
      .where(
        and(
          eq(sql`lower(trim(${employees.email}))`, candidate.email),
          isNull(employees.deletedAt),
        ),
      )
      .limit(1);
    const [priorHire] = await tx
      .select({ id: recruitmentCandidates.id })
      .from(recruitmentCandidates)
      .where(
        and(
          eq(recruitmentCandidates.email, candidate.email),
          eq(recruitmentCandidates.stage, "HIRED"),
        ),
      )
      .limit(1);
    if (duplicate || priorHire)
      throw conflict(
        "이메일이 같은 사원이 이미 원장에 등록되어 있습니다.",
        "RECRUITMENT_CONFLICT",
      );
    const [posting] = await tx
      .select()
      .from(recruitmentPostings)
      .where(eq(recruitmentPostings.id, candidate.postingId));
    const [employee] = await tx
      .insert(employees)
      .values({
        employeeNo: cmd.employeeNo,
        name: candidate.name,
        email: candidate.email,
        orgId: posting.orgId,
        position: posting.position,
        hireDate: cmd.hireDate,
        status: "ACTIVE",
      })
      .onConflictDoNothing({ target: employees.employeeNo })
      .returning({ id: employees.id });
    if (!employee)
      throw conflict("이미 등록된 사번입니다.", "RECRUITMENT_CONFLICT");
    update.stage = "HIRED";
    update.employeeId = employee.id;
    update.hireDate = cmd.hireDate;
    fields.push("employeeId", "hireDate");
    subjectIds.push(employee.id);
  }
  await tx
    .update(recruitmentCandidates)
    .set(update)
    .where(eq(recruitmentCandidates.id, candidate.id));
  return { id: update.employeeId ?? candidate.id, subjectIds, fields };
}

export async function changeRecruiting(
  ctx: ExecutionContext,
  command: RecruitmentCommand,
): Promise<{ id: string }> {
  const hash = createHash("sha256")
    .update(JSON.stringify(command))
    .digest("hex");
  const action = "recruiting." + command.action;
  try {
    return await db.transaction(async (tx) => {
      const { actor, canHire } = await authorize(tx, ctx, true);
      if (command.action === "hire" && !canHire) throw denied();
      const [prior] = await tx
        .select()
        .from(commandResults)
        .where(
          and(
            eq(commandResults.actorId, actor.id),
            eq(commandResults.operation, operation),
            eq(commandResults.idempotencyKey, command.requestId),
          ),
        );
      if (prior) {
        if (prior.authzVersion !== actor.authzVersion) throw denied();
        if (prior.payloadHash !== hash)
          throw conflict(
            "요청 ID가 다른 내용에 사용되었습니다.",
            "RECRUITMENT_CONFLICT",
          );
        return prior.result as { id: string };
      }
      const change = await apply(tx, command, canHire);
      const result = { id: change.id };
      await tx.insert(commandResults).values({
        actorId: actor.id,
        operation,
        idempotencyKey: command.requestId,
        payloadHash: hash,
        authzVersion: actor.authzVersion,
        httpStatus: 200,
        result,
      });
      await tx.insert(auditEvents).values({
        actorId: actor.id,
        action,
        correlationId: ctx.correlationId,
        outcome: "SUCCESS",
        subjectIds: change.subjectIds,
        changedFields: change.fields,
        source: "web",
      });
      return result;
    });
  } catch (error) {
    if (ctx.principal.kind === "user")
      await writeAudit(
        ctx,
        action,
        error instanceof ApiError && error.status === 403 ? "DENIED" : "FAILED",
      );
    throw error;
  }
}
