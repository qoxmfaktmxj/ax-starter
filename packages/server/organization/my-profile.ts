import type { MyProfile } from "../../contracts/my-profile";
import { can, canReadField, type ExecutionContext } from "../../core/authz";
import { getOrganizationOverview } from "./service";

export async function myProfile(ctx: ExecutionContext): Promise<MyProfile> {
  const account = {
    permissions: [...ctx.permissions],
    dataScope: ctx.dataScope,
    salaryRead: canReadField(ctx, "salary"),
  };
  if (!can(ctx, "emp.read")) return { ...account, profile: null };
  const { self } = await getOrganizationOverview(ctx, "self");
  return {
    ...account,
    profile: self.employee
      ? {
          employeeNo: self.employee.employeeNo,
          name: self.employee.name,
          status: self.employee.status,
          organization: self.organization?.name ?? null,
          corporation: self.corporation?.name ?? null,
          manager: self.manager?.name ?? null,
        }
      : null,
  };
}
