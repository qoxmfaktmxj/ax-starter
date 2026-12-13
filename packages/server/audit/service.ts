import { and, desc, gte, lte } from "drizzle-orm";
import { can, type ExecutionContext } from "../../core/authz";
import { db } from "../db";
import { auditEvents } from "../db/schema";
import { forbidden } from "../errors";

const auditPageSize = 100;

// 감사 기록은 조직 경계를 넘는 사원 변경 이력을 담으므로 전사 범위 계정만 조회한다.
export async function listAuditEvents(
  ctx: ExecutionContext,
  range: { from?: string | null; to?: string | null },
) {
  if (!can(ctx, "audit.read")) throw forbidden("감사 기록 권한이 없습니다");
  if (ctx.dataScope !== "ALL")
    throw forbidden("감사 기록은 전사 범위 계정만 조회할 수 있습니다");
  return db
    .select()
    .from(auditEvents)
    .where(
      and(
        range.from
          ? gte(auditEvents.occurredAt, new Date(range.from))
          : undefined,
        range.to ? lte(auditEvents.occurredAt, new Date(range.to)) : undefined,
      ),
    )
    .orderBy(desc(auditEvents.occurredAt))
    .limit(auditPageSize);
}
