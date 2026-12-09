import type { EmployeeRow } from "../contracts/employees";

export type DataScope = "ALL" | "ORG" | "SELF" | "ORG_TREE" | "CUSTOM";
export type FieldGroup =
  | "salary"
  | "bank"
  | "rrn"
  | "evaluation"
  | "contact"
  | "family"
  | "discipline";
export type FieldGrant = { read: boolean; write: boolean; export: boolean };
export type Permission =
  | "personnel.self"
  | "personnel.manage"
  | "personnel.discipline"
  | "personnel.contact"
  | "personnel.military"
  | "org.master.manage"
  | "maintenance.manage"
  | "retirement.manage"
  | "subcontract.manage"
  | "projects.manage"
  | "performance.manage"
  | "performance.self"
  | "recruiting.manage"
  | "hr.register.manage"
  | "benefits.self"
  | "benefits.manage"
  | "payroll.self"
  | "payroll.manage"
  | "finance.manage"
  | "sales.manage"
  | "manufacturing.manage"
  | "assets.manage"
  | "leave.self"
  | "leave.manage"
  | "training.manage"
  | "training.self"
  | "attendance.self"
  | "attendance.team"
  | "chat.use"
  | "chat.retention.manage"
  | "mail.use"
  | "emp.read"
  | "emp.create"
  | "emp.update"
  | "emp.delete"
  | "emp.export"
  | "file.upload"
  | "file.download"
  | "file.delete"
  | "audit.read"
  | "org.manage"
  | "education.draft"
  | "education.submit"
  | "approval.policy.manage"
  | "purchase.request"
  | "purchase.order.create"
  | "approval.decide";

export type ExecutionContext = {
  principal:
    | {
        kind: "user";
        actorId: string;
        employeeId: string | null;
        orgId: string | null;
        authzVersion: number;
      }
    | { kind: "system"; name: string; actorId: string; scope: DataScope };
  permissions: ReadonlySet<Permission>;
  dataScope: DataScope;
  fieldGrants: Partial<Record<FieldGroup, FieldGrant>>;
  correlationId: string;
};

export type TransactionalContext<T> = ExecutionContext & { tx: T };

const adminPermissions: Permission[] = [
  "personnel.manage",
  "personnel.discipline",
  "personnel.contact",
  "personnel.military",
  "org.master.manage",

  "retirement.manage",
  "hr.register.manage",
  "recruiting.manage",
  "performance.manage",
  "benefits.manage",
  "payroll.manage",
  "leave.manage",
  "training.manage",
  "attendance.self",
  "attendance.team",
  "chat.retention.manage",
  "mail.use",
  "emp.read",
  "emp.create",
  "emp.update",
  "emp.delete",
  "emp.export",
  "file.upload",
  "file.download",
  "file.delete",
  "audit.read",
  "org.manage",
  "approval.policy.manage",
  "purchase.request",
  "education.draft",
  "education.submit",
  "approval.decide",
];
const managerPermissions: Permission[] = [
  "benefits.manage",
  "leave.manage",
  "attendance.self",
  "attendance.team",
  "mail.use",
  "emp.read",
  "emp.create",
  "emp.update",
  "emp.export",
  "file.upload",
  "file.download",
  "education.draft",
  "education.submit",
  "approval.decide",
];

export const chatRoles = [
  "PLATFORM_ADMIN",
  "HR_ADMIN",
  "ORG_MANAGER",
  "PURCHASER",
  "PURCHASE_REQUESTER",
  "EDUCATION_REVIEWER",
  "PURCHASE_MANAGER",
];
export function policyForRole(roleCode: string) {
  const policy = basePolicy(roleCode);
  if (policy.permissions.has("attendance.self")) {
    const permissions = new Set<Permission>([
      ...policy.permissions,
      "benefits.self",
      "payroll.self",
      "leave.self",
      "training.self",
      "performance.self",
      "personnel.self",
    ]);
    if (chatRoles.includes(roleCode)) permissions.add("chat.use");
    return { ...policy, permissions };
  }
  return policy;
}
function basePolicy(roleCode: string): {
  permissions: ReadonlySet<Permission>;
  fieldGrants: ExecutionContext["fieldGrants"];
} {
  if (roleCode === "PLATFORM_ADMIN") {
    const hr = basePolicy("HR_ADMIN");
    return {
      ...hr,
      permissions: new Set<Permission>([
        ...hr.permissions,
        "finance.manage",
        "assets.manage",
        "sales.manage",
        "projects.manage",
        "manufacturing.manage",
        "maintenance.manage",
        "subcontract.manage",
        "purchase.order.create",
      ]),
    };
  }
  if (roleCode === "FINANCE_MANAGER")
    return {
      permissions: new Set(["finance.manage", "assets.manage"]),
      fieldGrants: {},
    };
  if (roleCode === "PRODUCTION_MANAGER")
    return {
      permissions: new Set([
        "manufacturing.manage",
        "maintenance.manage",
        "subcontract.manage",
      ]),
      fieldGrants: {},
    };
  if (roleCode === "SALES_MANAGER")
    return {
      permissions: new Set(["sales.manage", "projects.manage"]),
      fieldGrants: {},
    };
  if (roleCode === "HR_ADMIN")
    return {
      permissions: new Set(adminPermissions),
      fieldGrants: {
        salary: { read: true, write: true, export: true },
        evaluation: { read: true, write: true, export: false },
        contact: { read: true, write: true, export: true },
      },
    };
  if (roleCode === "ORG_MANAGER")
    return {
      permissions: new Set(managerPermissions),
      fieldGrants: { contact: { read: true, write: true, export: true } },
    };
  if (roleCode === "PURCHASER")
    return {
      permissions: new Set([
        "purchase.order.create",
        "mail.use",
        "attendance.self",
      ]),
      fieldGrants: {},
    };
  if (roleCode === "PURCHASE_REQUESTER")
    return {
      permissions: new Set(["purchase.request", "mail.use", "attendance.self"]),
      fieldGrants: {},
    };
  if (roleCode === "EDUCATION_REVIEWER" || roleCode === "PURCHASE_MANAGER")
    return {
      permissions: new Set(["approval.decide", "mail.use", "attendance.self"]),
      fieldGrants: {},
    };
  return { permissions: new Set(), fieldGrants: {} };
}

export function can(ctx: ExecutionContext, permission: Permission): boolean {
  return ctx.permissions.has(permission);
}

export function inScope(
  ctx: ExecutionContext,
  row: { id: string; orgId: string },
): boolean {
  if (ctx.dataScope === "ALL") return true;
  if (ctx.dataScope === "ORG")
    return Boolean(
      ctx.principal.kind === "user" && ctx.principal.orgId === row.orgId,
    );
  if (ctx.dataScope === "SELF")
    return Boolean(
      ctx.principal.kind === "user" && ctx.principal.employeeId === row.id,
    );
  return false;
}

export function canReadField(
  ctx: ExecutionContext,
  field: FieldGroup,
  forExport = false,
): boolean {
  const grant = ctx.fieldGrants[field];
  return Boolean(grant?.read && (!forExport || grant.export));
}

export function projectEmployee(
  ctx: ExecutionContext,
  row: EmployeeRow,
  forExport = false,
): EmployeeRow {
  const { email, monthlySalary, ...safe } = row;
  return {
    ...safe,
    ...(canReadField(ctx, "contact", forExport) ? { email } : {}),
    ...(canReadField(ctx, "salary", forExport) ? { monthlySalary } : {}),
  };
}
