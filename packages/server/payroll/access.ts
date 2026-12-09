import {
  canReadField,
  policyForRole,
  type ExecutionContext,
} from "../../core/authz";
import { approvalActor, requireGrant } from "../approvals/service";
import { ApiError } from "../auth/context";

export type PayrollActor = Awaited<ReturnType<typeof approvalActor>>;
export const payrollForbidden = () =>
  new ApiError(403, "FORBIDDEN", "급여 업무 권한을 확인하세요.");

export function requireManager(
  ctx: ExecutionContext,
  actor: PayrollActor,
  write = false,
) {
  requireGrant(ctx, actor, "payroll.manage");
  const field = policyForRole(actor.roleCode).fieldGrants.salary;
  if (
    !canReadField(ctx, "salary") ||
    !field?.read ||
    (write && (!ctx.fieldGrants.salary?.write || !field.write)) ||
    !["ALL", "ORG"].includes(actor.dataScope)
  )
    throw payrollForbidden();
}
