import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import {
  projectCommand,
  projectQuery,
  type ProjectSummary,
  type ProjectsWorkspace,
} from "../../contracts/projects";
import type { ExecutionContext } from "../../core/authz";
import {
  approvalActor,
  approvalWrite,
  command,
  requireGrant,
  type ApprovalTx,
} from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { employees, organizations, type appUsers } from "../db/schema";
import {
  projects,
  projectTasks,
  projectTimeEntries as entries,
} from "./tables";

const missing = () =>
  new ApiError(
    404,
    "NOT_FOUND",
    "프로젝트, 작업 또는 사원을 찾을 수 없습니다.",
  );
const conflict = () =>
  new ApiError(
    409,
    "VERSION_CONFLICT",
    "작업 상태가 변경됐습니다. 다시 조회하세요.",
  );
const seoulDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" });

function scope(ctx: ExecutionContext, actor: typeof appUsers.$inferSelect) {
  requireGrant(ctx, actor, "projects.manage");
  if (ctx.dataScope === "ALL" && actor.dataScope === "ALL")
    return { all: true, orgId: actor.orgId };
  if (
    ctx.dataScope === "ORG" &&
    actor.dataScope === "ORG" &&
    actor.orgId &&
    ctx.principal.kind === "user" &&
    ctx.principal.orgId === actor.orgId
  )
    return { all: false, orgId: actor.orgId };
  throw new ApiError(
    403,
    "FORBIDDEN",
    "프로젝트를 처리할 조직 권한이 필요합니다.",
  );
}

function activeEmployees(orgId: string) {
  return and(
    eq(employees.orgId, orgId),
    eq(employees.status, "ACTIVE"),
    isNull(employees.deletedAt),
  );
}

async function requireEmployee(tx: ApprovalTx, orgId: string, id: string) {
  const [row] = await tx
    .select({ id: employees.id })
    .from(employees)
    .where(and(activeEmployees(orgId), eq(employees.id, id)))
    .for("share");
  if (!row) throw missing();
}

function projectSummary(tx: ApprovalTx, orgId: string, id?: string) {
  return tx
    .select({
      id: projects.id,
      title: projects.title,
      owner: employees.name,
      budget: projects.budget,
      actualCost: sql<string>`coalesce((select sum(${entries.cost}) from ${entries} inner join ${projectTasks} on ${entries.taskId} = ${projectTasks.id} where ${projectTasks.projectId} = ${projects.id}), 0)::text`,
      minutes:
        sql<number>`coalesce((select sum(${entries.minutes}) from ${entries} inner join ${projectTasks} on ${entries.taskId} = ${projectTasks.id} where ${projectTasks.projectId} = ${projects.id}), 0)`.mapWith(
          Number,
        ),
      tasks:
        sql<number>`(select count(*) from ${projectTasks} where ${projectTasks.projectId} = ${projects.id})`.mapWith(
          Number,
        ),
      completed:
        sql<number>`(select count(*) from ${projectTasks} where ${projectTasks.projectId} = ${projects.id} and ${projectTasks.status} = 'DONE')`.mapWith(
          Number,
        ),
    })
    .from(projects)
    .innerJoin(employees, eq(employees.id, projects.ownerId))
    .where(
      and(eq(projects.orgId, orgId), id ? eq(projects.id, id) : undefined),
    );
}

async function projectDetail(tx: ApprovalTx, project: ProjectSummary) {
  const tasks = await tx
    .select({
      id: projectTasks.id,
      title: projectTasks.title,
      owner: employees.name,
      status: projectTasks.status,
      rowVersion: projectTasks.rowVersion,
      actualCost: sql<string>`coalesce((select sum(${entries.cost}) from ${entries} where ${entries.taskId} = ${projectTasks.id}), 0)::text`,
      minutes:
        sql<number>`coalesce((select sum(${entries.minutes}) from ${entries} where ${entries.taskId} = ${projectTasks.id}), 0)`.mapWith(
          Number,
        ),
    })
    .from(projectTasks)
    .innerJoin(employees, eq(employees.id, projectTasks.ownerId))
    .where(eq(projectTasks.projectId, project.id))
    .orderBy(asc(projectTasks.createdAt), asc(projectTasks.id));
  const time = await tx
    .select({
      id: entries.id,
      date: entries.date,
      taskId: entries.taskId,
      employee: employees.name,
      minutes: entries.minutes,
      hourlyRate: entries.hourlyRate,
      cost: entries.cost,
    })
    .from(entries)
    .innerJoin(projectTasks, eq(projectTasks.id, entries.taskId))
    .innerJoin(employees, eq(employees.id, entries.employeeId))
    .where(eq(projectTasks.projectId, project.id))
    .orderBy(desc(entries.date), desc(entries.id))
    .limit(100);
  return { project, tasks, time };
}

export function projectsWorkspace(
  ctx: ExecutionContext,
  query: unknown,
): Promise<ProjectsWorkspace> {
  return db.transaction(
    async (tx) => {
      const access = scope(ctx, await approvalActor(tx, ctx));
      const { orgId: requested, projectId, page } = projectQuery.parse(query);
      if (!access.all && requested && requested !== access.orgId)
        throw missing();
      const available = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(
          !access.all && access.orgId
            ? eq(organizations.id, access.orgId)
            : undefined,
        )
        .orderBy(organizations.code);
      const orgId = requested ?? access.orgId ?? available[0]?.id ?? null;
      if (!orgId)
        return {
          orgId,
          organizations: available,
          employees: [],
          projects: [],
          hasNext: false,
          detail: null,
        };
      if (!available.some((org) => org.id === orgId)) throw missing();
      const rows = await projectSummary(tx, orgId)
        .orderBy(desc(projects.createdAt), desc(projects.id))
        .limit(31)
        .offset((page - 1) * 30);
      let detail: ProjectsWorkspace["detail"] = null;
      if (projectId) {
        const [project] = await projectSummary(tx, orgId, projectId);
        if (!project) throw missing();
        detail = await projectDetail(tx, project);
      }
      return {
        orgId,
        organizations: available,
        employees: await tx
          .select({
            id: employees.id,
            name: employees.name,
            employeeNo: employees.employeeNo,
          })
          .from(employees)
          .where(activeEmployees(orgId))
          .orderBy(employees.employeeNo),
        projects: rows.slice(0, 30),
        hasNext: rows.length > 30,
        detail,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

const changedFields = {
  project: ["title", "ownerId", "budget"],
  task: ["projectId", "title", "ownerId", "status"],
  status: ["status", "rowVersion"],
  time: ["taskId", "employeeId", "date", "minutes", "hourlyRate", "cost"],
};

export function applyProjectCommand(ctx: ExecutionContext, body: unknown) {
  const input = projectCommand.parse(body);
  const { orgId } = input;
  const operation = "projects." + input.action;
  return approvalWrite(ctx, operation, async (tx, actor) => {
    const access = scope(ctx, actor);
    if (!access.all && orgId !== access.orgId) throw missing();
    return command(
      tx,
      ctx,
      actor,
      operation,
      input.requestId,
      input,
      async () => {
        if (input.action === "project") {
          await requireEmployee(tx, orgId, input.ownerId);
          const [project] = await tx
            .insert(projects)
            .values({
              orgId,
              title: input.title,
              ownerId: input.ownerId,
              budget: input.budget,
              createdBy: actor.id,
            })
            .returning({ id: projects.id });
          return project;
        }
        if (input.action === "task") {
          const [project] = await tx
            .select({ id: projects.id })
            .from(projects)
            .where(
              and(eq(projects.orgId, orgId), eq(projects.id, input.projectId)),
            );
          if (!project) throw missing();
          await requireEmployee(tx, orgId, input.ownerId);
          const [task] = await tx
            .insert(projectTasks)
            .values({
              projectId: project.id,
              title: input.title,
              ownerId: input.ownerId,
              createdBy: actor.id,
            })
            .returning({ id: projectTasks.id });
          return task;
        }
        const [result] = await tx
          .select({ task: projectTasks })
          .from(projectTasks)
          .innerJoin(projects, eq(projects.id, projectTasks.projectId))
          .where(
            and(eq(projects.orgId, orgId), eq(projectTasks.id, input.taskId)),
          )
          .for("update", { of: projectTasks });
        if (!result) throw missing();
        const { task } = result;
        if (input.action === "status") {
          if (
            input.rowVersion !== task.rowVersion ||
            (input.status === "DOING"
              ? task.status !== "TODO"
              : task.status !== "DOING")
          )
            throw conflict();
          await tx
            .update(projectTasks)
            .set({ status: input.status, rowVersion: task.rowVersion + 1 })
            .where(eq(projectTasks.id, task.id));
          return { id: task.id };
        }
        if (task.status !== "DOING") throw conflict();
        if (input.date > seoulDate.format(new Date()))
          throw new ApiError(
            422,
            "VALIDATION",
            "투입일은 오늘까지 선택할 수 있습니다.",
          );
        await requireEmployee(tx, orgId, input.employeeId);
        const cost = (
          (BigInt(input.hourlyRate) * BigInt(input.minutes) + 30n) /
          60n
        ).toString();
        const [time] = await tx
          .insert(entries)
          .values({
            taskId: task.id,
            employeeId: input.employeeId,
            date: input.date,
            minutes: input.minutes,
            hourlyRate: input.hourlyRate,
            cost,
            createdBy: actor.id,
          })
          .returning({ id: entries.id });
        return time;
      },
      changedFields[input.action],
    );
  });
}
