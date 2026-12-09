import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { financeReports } from "@/packages/server/finance/service";

export const GET = workspaceRoute("GET", (ctx, request) =>
  financeReports(ctx, Object.fromEntries(new URL(request.url).searchParams)),
);
