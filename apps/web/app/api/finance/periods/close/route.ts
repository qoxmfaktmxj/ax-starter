import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { closeFinancePeriod } from "@/packages/server/finance/periods";

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  closeFinancePeriod(ctx, body),
);
