import type { WorkspaceHome } from "../../contracts/home";
import { can, canReadField, type ExecutionContext } from "../../core/authz";
import { ApiError } from "../auth/context";
import { getLatestEducationDraft } from "../education-requests/service";
import { listApprovals } from "../approvals/service";
import { getHomeMode } from "./service";
import { getOrganizationOverview } from "../organization/service";

async function readSection<T>(read: Promise<T> | null) {
  try {
    return { data: await read, failed: false };
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.status === 401 || error.status === 403)
    )
      throw error;
    return { data: null, failed: true };
  }
}

export async function workspaceHome(
  ctx: ExecutionContext,
  includeApprovals: boolean,
): Promise<WorkspaceHome> {
  const [initialMode, latestDraft, directory, approvals] = await Promise.all([
    getHomeMode(ctx),
    readSection(
      can(ctx, "education.draft") ? getLatestEducationDraft(ctx) : null,
    ),
    readSection(
      can(ctx, "emp.read") ? getOrganizationOverview(ctx, "self") : null,
    ),
    readSection(
      includeApprovals && can(ctx, "approval.decide")
        ? listApprovals(ctx, "pending", 1, 3)
        : null,
    ),
  ]);
  return {
    initialMode,
    permissions: [...ctx.permissions],
    dataScope: ctx.dataScope,
    salaryRead: canReadField(ctx, "salary"),
    latestDraft: latestDraft.data,
    failed: {
      education: latestDraft.failed,
      organization: directory.failed,
      approvals: approvals.failed,
    },
    pendingApprovals:
      approvals.data?.rows.map(({ id, receipt, title }) => ({
        id,
        receipt,
        title,
      })) ?? [],
    organization: directory.data?.self ?? {
      employee: null,
      organization: null,
      manager: null,
    },
  };
}
