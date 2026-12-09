import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { financeWorkspace } from "@/packages/server/finance/service";

export const GET = workspaceRoute("GET", (ctx, request) =>
  financeWorkspace(
    ctx,
    new URL(request.url).searchParams.get("page") ?? undefined,
  ),
);
