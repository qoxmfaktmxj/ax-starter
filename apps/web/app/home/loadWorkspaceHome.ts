import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { can } from "@/packages/core/authz";
import {
  ApiError,
  resolveRequestContext,
} from "@/packages/server/auth/context";
import { getLatestEducationDraft } from "@/packages/server/education-requests/service";
import { listApprovals } from "@/packages/server/approvals/service";
import { getHomeMode } from "@/packages/server/home/service";
import { getOrganizationOverview } from "@/packages/server/organization/service";

export async function loadWorkspaceHome(includeApprovals: boolean) {
  try {
    const ctx = await resolveRequestContext(await headers());
    const [initialMode, latestDraft, directory, approvals] = await Promise.all([
      getHomeMode(ctx),
      can(ctx, "education.draft") ? getLatestEducationDraft(ctx) : null,
      can(ctx, "emp.read") ? getOrganizationOverview(ctx, "self") : null,
      includeApprovals && can(ctx, "approval.decide")
        ? listApprovals(ctx, "pending", 1, 3)
        : null,
    ]);
    return {
      initialMode,
      permissions: [...ctx.permissions],
      dataScope: ctx.dataScope,
      latestDraft,
      pendingApprovals:
        approvals?.rows.map(({ id, receipt, title }) => ({
          id,
          receipt,
          title,
        })) ?? [],
      organization: directory?.self ?? {
        employee: null,
        organization: null,
        manager: null,
      },
    };
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 401) redirect("/login");
      if (error.status === 403) return null;
    }
    throw error;
  }
}
