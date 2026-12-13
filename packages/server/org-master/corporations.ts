import { and, asc, desc, eq, isNull, lte, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  corporationCommand,
  type CorporationDirectory,
} from "../../contracts/corporations";
import type { ExecutionContext } from "../../core/authz";
import { businessDate } from "../../core/time-zone";
import { approvalActor, approvalWrite, command } from "../approvals/service";
import { serverTime } from "../attendance/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { organizations } from "../db/schema";
import { requireOrgMaster } from "./service";
import { corporationAssignments as links, corporations } from "./tables";

const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
const conflict = (message: string) => new ApiError(409, "CONFLICT", message);
const missing = () =>
  new ApiError(404, "NOT_FOUND", "법인 또는 부서를 찾을 수 없습니다.");

export async function readCorporations(
  ctx: ExecutionContext,
  q: URLSearchParams,
): Promise<CorporationDirectory> {
  const query = z
    .strictObject({ asOf: z.iso.date().optional(), orgId: z.uuid().optional() })
    .safeParse(Object.fromEntries(q));
  if (!query.success) throw invalid("기준일과 부서를 확인하세요.");
  return db.transaction(
    async (tx) => {
      requireOrgMaster(ctx, await approvalActor(tx, ctx));
      const today = businessDate(await serverTime(tx));
      const asOf = query.data.asOf ?? today;
      const directory = await tx
        .select()
        .from(corporations)
        .orderBy(asc(corporations.code));
      const effective = tx
        .selectDistinctOn([links.orgId], {
          orgId: links.orgId,
          corporationId: links.corporationId,
        })
        .from(links)
        .where(and(isNull(links.cancelledAt), lte(links.startsOn, asOf)))
        .orderBy(links.orgId, desc(links.startsOn))
        .as("effective");
      const lastScheduled = tx
        .selectDistinctOn([links.orgId], { orgId: links.orgId, id: links.id })
        .from(links)
        .where(isNull(links.cancelledAt))
        .orderBy(links.orgId, desc(links.startsOn))
        .as("last_scheduled");
      const departments = await tx
        .select({
          id: organizations.id,
          code: organizations.code,
          name: organizations.name,
          corporationId: effective.corporationId,
          latestId: lastScheduled.id,
        })
        .from(organizations)
        .leftJoin(effective, eq(effective.orgId, organizations.id))
        .leftJoin(lastScheduled, eq(lastScheduled.orgId, organizations.id))
        .orderBy(asc(organizations.code));
      const history = query.data.orgId
        ? await tx
            .select({
              id: links.id,
              orgId: links.orgId,
              corporationId: links.corporationId,
              startsOn: links.startsOn,
              reason: links.reason,
              cancelled: sql<boolean>`${links.cancelledAt} is not null`,
            })
            .from(links)
            .where(eq(links.orgId, query.data.orgId))
            .orderBy(desc(links.startsOn), asc(links.id))
        : [];
      return { today, asOf, corporations: directory, departments, history };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );
}

export async function changeCorporation(ctx: ExecutionContext, raw: unknown) {
  const parsed = corporationCommand.safeParse(raw);
  if (!parsed.success) throw invalid("법인 기준 입력값을 확인하세요.");
  const input = parsed.data,
    action = "org.corporation." + input.action;
  return approvalWrite(ctx, action, async (tx, actor) => {
    requireOrgMaster(ctx, actor);
    return command(
      tx,
      ctx,
      actor,
      action,
      input.requestId,
      input,
      async () => {
        if (input.action === "save") {
          if ((input.id === null) !== (input.rowVersion === null))
            throw invalid("법인 변경 버전을 확인하세요.");
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended('org.corporation.catalog',0))`,
          );
          const [duplicate] = await tx
            .select({ id: corporations.id })
            .from(corporations)
            .where(
              and(
                input.id ? ne(corporations.id, input.id) : undefined,
                or(
                  eq(corporations.code, input.code),
                  input.businessNumber
                    ? eq(corporations.businessNumber, input.businessNumber)
                    : undefined,
                ),
              ),
            );
          const values = {
            code: input.code,
            name: input.name,
            businessNumber: input.businessNumber,
          };
          if (duplicate)
            throw conflict("이미 등록된 법인 코드 또는 사업자등록번호입니다.");
          if (input.id) {
            const [current] = await tx
              .select()
              .from(corporations)
              .where(eq(corporations.id, input.id));
            if (!current) throw missing();
            if (current.code !== input.code)
              throw invalid("등록한 법인 코드는 변경할 수 없습니다.");
            if (current.rowVersion !== input.rowVersion)
              throw conflict("법인 정보가 변경되었습니다. 다시 조회하세요.");
            const [row] = await tx
              .update(corporations)
              .set({ ...values, rowVersion: current.rowVersion + 1 })
              .where(eq(corporations.id, input.id))
              .returning({ id: corporations.id });
            return row;
          }
          const [row] = await tx
            .insert(corporations)
            .values(values)
            .returning({ id: corporations.id });
          return row;
        }
        const [org] = await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, input.orgId))
          .for("update");
        if (!org) throw missing();
        const now = await serverTime(tx),
          today = businessDate(now);
        const [latest] = await tx
          .select()
          .from(links)
          .where(and(eq(links.orgId, input.orgId), isNull(links.cancelledAt)))
          .orderBy(desc(links.startsOn))
          .limit(1);
        if (input.action === "cancel") {
          if (
            !latest ||
            latest.id !== input.assignmentId ||
            latest.startsOn <= today
          )
            throw conflict("마지막으로 예약한 미래 소속만 취소할 수 있습니다.");
          await tx
            .update(links)
            .set({ cancelledAt: now, cancelledBy: actor.id })
            .where(eq(links.id, latest.id));
          return { id: latest.id };
        }
        if ((latest?.id ?? null) !== input.previousId)
          throw conflict("부서 소속이 변경되었습니다. 다시 조회하세요.");
        if (
          (latest && input.startsOn <= latest.startsOn) ||
          (latest && input.startsOn < today)
        )
          throw invalid(
            "새 소속은 기존 이력 이후의 오늘 또는 미래 날짜에 배정하세요.",
          );
        if (latest?.corporationId === input.corporationId)
          throw invalid("이전 배정과 다른 법인을 선택하세요.");
        const [entity] = await tx
          .select({ id: corporations.id })
          .from(corporations)
          .where(eq(corporations.id, input.corporationId));
        if (!entity) throw missing();
        const [row] = await tx
          .insert(links)
          .values({
            orgId: org.id,
            corporationId: entity.id,
            startsOn: input.startsOn,
            reason: input.reason,
            registeredBy: actor.id,
          })
          .returning({ id: links.id });
        return row;
      },
      input.action === "save"
        ? ["code", "name", "businessNumber"]
        : input.action === "assign"
          ? ["orgId", "corporationId", "startsOn", "reason"]
          : ["cancelledAt"],
    );
  });
}
