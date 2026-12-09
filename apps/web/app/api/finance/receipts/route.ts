import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { billableFinanceReceipts } from "@/packages/server/finance/settlements";

export const GET = workspaceRoute("GET", (ctx, request) =>
  billableFinanceReceipts(
    ctx,
    new URL(request.url).searchParams.get("page") ?? undefined,
  ),
);
