import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { can } from "@/packages/core/authz";
import {
  ApiError,
  resolveRequestContext,
} from "@/packages/server/auth/context";
import { getOrganizationOverview } from "@/packages/server/organization/service";

export async function loadMyProfile() {
  try {
    const ctx = await resolveRequestContext(await headers());
    const account = {
      permissions: [...ctx.permissions],
      dataScope: ctx.dataScope,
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
            manager: self.manager?.name ?? null,
          }
        : null,
    };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) redirect("/login");
    if (error instanceof ApiError && error.status === 403) return null;
    throw error;
  }
}

export type MyProfile = Awaited<ReturnType<typeof loadMyProfile>>;
