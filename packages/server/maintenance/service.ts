import { and, desc, eq, isNull, sql } from "drizzle-orm";
import {
  maintenanceCommand,
  type MaintenanceWorkspace,
} from "../../contracts/maintenance";
import type { ExecutionContext } from "../../core/authz";
import {
  approvalActor,
  approvalWrite,
  command,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { fixedAssets, assetDisposals } from "../assets/tables";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { employees, organizations } from "../db/schema";
import {
  maintenanceEquipment as equipment,
  maintenanceLogs as logs,
  maintenancePlans as plans,
  maintenanceTickets as tickets,
} from "./tables";
import { conflict, forbidden as _forbidden } from "../errors";

const forbidden = () =>
  _forbidden("이 조직의 설비보전 업무를 이용할 수 없습니다.");
const invalid = (message: string) =>
  new ApiError(400, "INVALID_MAINTENANCE_INPUT", message);
function scope(
  ctx: ExecutionContext,
  actor: Awaited<ReturnType<typeof approvalActor>>,
) {
  requireGrant(ctx, actor, "maintenance.manage");
  if (ctx.dataScope === "ALL" && actor.dataScope === "ALL")
    return { all: true, id: actor.orgId };
  if (ctx.dataScope === "ORG" && actor.dataScope === "ORG" && actor.orgId)
    return { all: false, id: actor.orgId };
  throw forbidden();
}
function eligibleAssignees(orgId: string) {
  return and(
    eq(employees.orgId, orgId),
    eq(employees.status, "ACTIVE"),
    isNull(employees.deletedAt),
  );
}

export function readMaintenance(
  ctx: ExecutionContext,
  selection: string | null,
): Promise<MaintenanceWorkspace> {
  return db.transaction(
    async (tx) => {
      const access = scope(ctx, await approvalActor(tx, ctx));
      const orgs = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(access.all ? undefined : eq(organizations.id, access.id!))
        .orderBy(organizations.name);
      if (selection && !orgs.some((org) => org.id === selection))
        throw forbidden();
      const orgId =
        selection ??
        orgs.find((org) => org.id === access.id)?.id ??
        orgs[0]?.id ??
        null;
      if (!orgId)
        return {
          orgId,
          organizations: orgs,
          assets: [],
          assignees: [],
          equipment: [],
          plans: [],
          tickets: [],
          logs: [],
        };
      const assetRows = access.all
        ? await tx
            .select({
              id: fixedAssets.id,
              code: fixedAssets.code,
              name: fixedAssets.name,
            })
            .from(fixedAssets)
            .leftJoin(equipment, eq(fixedAssets.id, equipment.assetId))
            .leftJoin(
              assetDisposals,
              eq(fixedAssets.id, assetDisposals.assetId),
            )
            .where(and(isNull(equipment.id), isNull(assetDisposals.assetId)))
            .orderBy(fixedAssets.code)
        : [];
      const assignees = await tx
        .select({
          id: employees.id,
          code: employees.employeeNo,
          name: employees.name,
        })
        .from(employees)
        .where(eligibleAssignees(orgId))
        .orderBy(employees.employeeNo);
      const equipmentRows = await tx
        .select({
          id: equipment.id,
          code: equipment.code,
          name: equipment.name,
          location: equipment.location,
          assetId: equipment.assetId,
          assetCode: fixedAssets.code,
        })
        .from(equipment)
        .leftJoin(fixedAssets, eq(equipment.assetId, fixedAssets.id))
        .where(eq(equipment.orgId, orgId))
        .orderBy(equipment.code);
      const planRows = await tx
        .selectDistinct({
          id: plans.id,
          code: plans.code,
          equipmentId: plans.equipmentId,
          title: plans.title,
          dueDate: plans.dueDate,
          intervalDays: plans.intervalDays,
          scheduled: sql<boolean>`${tickets.id} is not null`,
        })
        .from(plans)
        .leftJoin(
          tickets,
          and(eq(tickets.planId, plans.id), eq(tickets.dueDate, plans.dueDate)),
        )
        .where(eq(plans.orgId, orgId))
        .orderBy(plans.dueDate, plans.code);
      const ticketRows = await tx
        .select()
        .from(tickets)
        .where(eq(tickets.orgId, orgId))
        .orderBy(desc(tickets.id));
      const logRows = await tx
        .select({
          id: logs.id,
          ticketId: logs.ticketId,
          event: logs.event,
          note: logs.note,
          minutes: logs.minutes,
          createdAt: logs.createdAt,
        })
        .from(logs)
        .innerJoin(tickets, eq(logs.ticketId, tickets.id))
        .where(eq(tickets.orgId, orgId))
        .orderBy(desc(logs.createdAt), desc(logs.id));
      return {
        orgId,
        organizations: orgs,
        assets: assetRows,
        assignees,
        equipment: equipmentRows,
        plans: planRows,
        tickets: ticketRows,
        logs: logRows.map((log) => ({
          ...log,
          createdAt: log.createdAt.toISOString(),
        })),
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

async function requireEquipment(tx: ApprovalTx, orgId: string, id: string) {
  const [row] = await tx
    .select({ id: equipment.id })
    .from(equipment)
    .where(and(eq(equipment.orgId, orgId), eq(equipment.id, id)));
  if (!row) throw invalid("같은 조직에 등록된 설비를 선택하세요.");
}

function nextDate(date: string, intervalDays: number) {
  const day = new Date(date + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() + intervalDays);
  const result = day.toISOString().split("T")[0];
  if (result.length !== 10) throw invalid("예방보전 예정일 범위를 확인하세요.");
  return result;
}

export function executeMaintenance(ctx: ExecutionContext, body: unknown) {
  const input = maintenanceCommand.parse(body);
  const { orgId } = input;
  const operation = "maintenance." + input.action;
  return approvalWrite(ctx, operation, async (tx, actor) => {
    const access = scope(ctx, actor);
    if (!access.all && orgId !== access.id) throw forbidden();
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, orgId));
    if (!org) throw forbidden();
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${"maintenance:" + orgId}, 0))`,
    );
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        switch (input.action) {
          case "equipment": {
            if (input.assetId) {
              if (!access.all) throw forbidden();
              const [asset] = await tx
                .select({ id: fixedAssets.id })
                .from(fixedAssets)
                .where(eq(fixedAssets.id, input.assetId))
                .for("share");
              if (!asset) throw invalid("등록된 고정자산을 선택하세요.");
              const [disposal] = await tx
                .select({ id: assetDisposals.assetId })
                .from(assetDisposals)
                .where(eq(assetDisposals.assetId, asset.id));
              if (disposal) throw invalid("이미 처분한 자산입니다.");
            }
            const [row] = await tx
              .insert(equipment)
              .values(input)
              .onConflictDoNothing()
              .returning({ id: equipment.id });
            if (!row)
              throw conflict(
                "이미 등록한 설비 코드 또는 고정자산입니다.",
                "MAINTENANCE_CONFLICT",
              );
            return row;
          }
          case "plan": {
            await requireEquipment(tx, orgId, input.equipmentId);
            nextDate(input.dueDate, input.intervalDays);
            const [row] = await tx
              .insert(plans)
              .values(input)
              .onConflictDoNothing()
              .returning({ id: plans.id });
            if (!row)
              throw conflict(
                "이미 등록한 예방보전 계획 코드입니다.",
                "MAINTENANCE_CONFLICT",
              );
            return row;
          }
          case "schedule": {
            const [plan] = await tx
              .select()
              .from(plans)
              .where(and(eq(plans.orgId, orgId), eq(plans.id, input.planId)));
            if (!plan) throw invalid("같은 조직의 예방보전 계획을 선택하세요.");
            if (plan.dueDate !== input.dueDate)
              throw conflict(
                "예방보전 예정일이 변경되었습니다. 다시 조회하세요.",
                "MAINTENANCE_CONFLICT",
              );
            const [row] = await tx
              .insert(tickets)
              .values({
                orgId,
                code: "PM-" + plan.code + "-" + plan.dueDate,
                equipmentId: plan.equipmentId,
                planId: plan.id,
                dueDate: plan.dueDate,
                title: plan.title,
                description: "",
                requester: "",
                source: "PREVENTIVE",
              })
              .onConflictDoNothing()
              .returning({ id: tickets.id });
            if (!row)
              throw conflict(
                "이미 작업을 생성한 예방보전 예정일입니다.",
                "MAINTENANCE_CONFLICT",
              );
            await tx.insert(logs).values({
              ticketId: row.id,
              actorId: actor.id,
              event: input.action,
            });
            return row;
          }
          case "request": {
            if (input.code.toUpperCase().startsWith("PM-"))
              throw invalid(
                "서비스 접수 코드에는 PM- 접두사를 사용할 수 없습니다.",
              );
            await requireEquipment(tx, orgId, input.equipmentId);
            const [row] = await tx
              .insert(tickets)
              .values(input)
              .onConflictDoNothing()
              .returning({ id: tickets.id });
            if (!row)
              throw conflict(
                "이미 등록한 서비스 접수 코드입니다.",
                "MAINTENANCE_CONFLICT",
              );
            await tx.insert(logs).values({
              ticketId: row.id,
              actorId: actor.id,
              event: input.action,
            });
            return row;
          }
          case "assign":
          case "start":
          case "log":
          case "close": {
            // 조직 잠금 키의 UUID 표기가 달라도 같은 작업의 상태 전이는 직렬화한다.
            const [ticket] = await tx
              .select()
              .from(tickets)
              .where(
                and(eq(tickets.orgId, orgId), eq(tickets.id, input.ticketId)),
              )
              .for("update");
            if (!ticket) throw invalid("같은 조직에 접수된 작업을 선택하세요.");
            const stale = () =>
              conflict(
                "작업 상태가 변경되었습니다. 다시 조회하세요.",
                "MAINTENANCE_CONFLICT",
              );
            if (ticket.rowVersion !== input.rowVersion) throw stale();
            const patch: Partial<typeof tickets.$inferInsert> = {
              rowVersion: ticket.rowVersion + 1,
            };
            let note = "";
            let minutes = 0;
            if (input.action === "assign") {
              if (!["OPEN", "ASSIGNED"].includes(ticket.status))
                throw conflict(
                  "접수 또는 배정 상태인 작업을 선택하세요.",
                  "MAINTENANCE_CONFLICT",
                );
              const [assignee] = await tx
                .select({ id: employees.id, name: employees.name })
                .from(employees)
                .where(
                  and(
                    eligibleAssignees(orgId),
                    eq(employees.id, input.assigneeId),
                  ),
                )
                .for("share");
              if (!assignee)
                throw invalid("같은 조직에서 근무 중인 담당자를 선택하세요.");
              patch.status = "ASSIGNED";
              patch.assigneeId = assignee.id;
              note = assignee.name;
            } else if (input.action === "start") {
              if (ticket.status !== "ASSIGNED")
                throw conflict(
                  "담당자에게 배정된 작업을 시작할 수 있습니다.",
                  "MAINTENANCE_CONFLICT",
                );
              patch.status = "IN_PROGRESS";
            } else {
              if (ticket.status !== "IN_PROGRESS")
                throw conflict(
                  "진행 중인 작업을 선택하세요.",
                  "MAINTENANCE_CONFLICT",
                );
              note = input.note;
              if (input.action === "log") minutes = input.minutes;
              else {
                const [workLog] = await tx
                  .select({ id: logs.id })
                  .from(logs)
                  .where(
                    and(eq(logs.ticketId, ticket.id), eq(logs.event, "log")),
                  )
                  .limit(1);
                if (!workLog)
                  throw conflict(
                    "작업 실적을 등록한 후 종료하세요.",
                    "MAINTENANCE_CONFLICT",
                  );
                patch.status = "CLOSED";
                if (ticket.planId && ticket.dueDate) {
                  const [plan] = await tx
                    .select()
                    .from(plans)
                    .where(eq(plans.id, ticket.planId));
                  const [advanced] = await tx
                    .update(plans)
                    .set({
                      dueDate: nextDate(ticket.dueDate, plan.intervalDays),
                    })
                    .where(
                      and(
                        eq(plans.id, plan.id),
                        eq(plans.orgId, orgId),
                        eq(plans.dueDate, ticket.dueDate),
                      ),
                    )
                    .returning({ id: plans.id });
                  if (!advanced)
                    throw conflict(
                      "예방보전 예정일이 변경되었습니다. 다시 조회하세요.",
                      "MAINTENANCE_CONFLICT",
                    );
                }
              }
            }
            const [updated] = await tx
              .update(tickets)
              .set(patch)
              .where(
                and(
                  eq(tickets.id, ticket.id),
                  eq(tickets.orgId, orgId),
                  eq(tickets.rowVersion, ticket.rowVersion),
                  eq(tickets.status, ticket.status),
                ),
              )
              .returning({ id: tickets.id });
            if (!updated) throw stale();
            await tx.insert(logs).values({
              ticketId: ticket.id,
              actorId: actor.id,
              event: input.action,
              note,
              minutes,
            });
            return { id: ticket.id };
          }
        }
      },
      [input.action],
    );
  });
}
