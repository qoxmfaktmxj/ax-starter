import { and, asc, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { departmentCommand, type Department } from "../../contracts/org-master";
import type { ExecutionContext } from "../../core/authz";
import {
  approvalActor,
  approvalWrite,
  command,
  requireGrant,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { employees, organizations } from "../db/schema";

const forbidden = () =>
  new ApiError(403, "FORBIDDEN", "전사 조직 기준을 관리할 권한이 없습니다.");
export function requireOrgMaster(
  ctx: ExecutionContext,
  actor: Awaited<ReturnType<typeof approvalActor>>,
) {
  if (actor.dataScope !== "ALL" || ctx.dataScope !== "ALL") throw forbidden();
  requireGrant(ctx, actor, "org.master.manage");
}
const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
const duplicate = () =>
  new ApiError(409, "CONFLICT", "이미 등록된 부서 코드입니다.");
const departmentFields = {
  id: organizations.id,
  code: organizations.code,
  name: organizations.name,
  parentId: organizations.parentId,
  rowVersion: organizations.rowVersion,
};

export async function listDepartments(
  ctx: ExecutionContext,
): Promise<Department[]> {
  return db.transaction(
    async (tx) => {
      const actor = await approvalActor(tx, ctx);
      requireOrgMaster(ctx, actor);
      return tx
        .select({
          ...departmentFields,
          directEmployeeCount: count(employees.id),
        })
        .from(organizations)
        .leftJoin(
          employees,
          and(
            eq(employees.orgId, organizations.id),
            isNull(employees.deletedAt),
            inArray(employees.status, ["ACTIVE", "LEAVE"]),
          ),
        )
        .groupBy(organizations.id)
        .orderBy(asc(organizations.code));
    },
    { accessMode: "read only" },
  );
}

export async function saveDepartment(ctx: ExecutionContext, raw: unknown) {
  const parsed = departmentCommand.safeParse(raw);
  if (!parsed.success)
    throw invalid("부서 코드, 이름, 상위 부서를 확인하세요.");
  const { id, rowVersion, requestId, ...values } = parsed.data;
  const action = "org.master.save";
  return approvalWrite(ctx, action, async (tx, actor) => {
    requireOrgMaster(ctx, actor);
    return command(
      tx,
      ctx,
      actor,
      action,
      requestId,
      parsed.data,
      async () => {
        // 서로 다른 부서의 동시 이동도 한 계층에서 검증한다.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended('org.master.hierarchy', 0))`,
        );
        const [target] = id
          ? await tx
              .select(departmentFields)
              .from(organizations)
              .where(eq(organizations.id, id))
              .for("no key update")
          : [];
        if (id && !target)
          throw new ApiError(
            404,
            "NOT_FOUND",
            "변경할 부서를 찾을 수 없습니다.",
          );
        if (target && target.rowVersion !== rowVersion)
          throw new ApiError(
            409,
            "VERSION_CONFLICT",
            "부서 정보가 변경되었습니다. 목록을 다시 조회하세요.",
          );
        const hierarchy = await tx.select(departmentFields).from(organizations);
        if (hierarchy.some((row) => row.code === values.code && row.id !== id))
          throw duplicate();
        const parents = new Map(hierarchy.map((row) => [row.id, row.parentId]));
        const visited = new Set(id ? [id] : []);
        for (let parent = values.parentId; parent !== null; ) {
          if (visited.has(parent))
            throw invalid(
              "자기 부서 또는 하위 부서를 상위 부서로 지정할 수 없습니다.",
            );
          const next = parents.get(parent);
          if (next === undefined)
            throw invalid("상위 부서를 찾을 수 없습니다.");
          visited.add(parent);
          parent = next;
        }
        if (!target) {
          const [created] = await tx
            .insert(organizations)
            .values(values)
            .onConflictDoNothing({ target: organizations.code })
            .returning({
              id: organizations.id,
              rowVersion: organizations.rowVersion,
            });
          if (!created) throw duplicate();
          return created;
        }
        const [updated] = await tx
          .update(organizations)
          .set({ ...values, rowVersion: target.rowVersion + 1 })
          .where(eq(organizations.id, target.id))
          .returning({
            id: organizations.id,
            rowVersion: organizations.rowVersion,
          });
        return updated;
      },
      ["code", "name", "parentId"],
    );
  });
}
