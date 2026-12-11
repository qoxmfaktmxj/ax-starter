import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { refundFinanceCredit } from "@/packages/server/finance/credits";
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  refundFinanceCredit(ctx, body),
);
