import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { allocateFinanceCredit } from "@/packages/server/finance/credits";
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  allocateFinanceCredit(ctx, body),
);
