import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { saveFinanceAccount } from "@/packages/server/finance/service";

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  saveFinanceAccount(ctx, body),
);
