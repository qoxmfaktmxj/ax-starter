import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { saveFinanceJournal } from "@/packages/server/finance/service";

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  saveFinanceJournal(ctx, body),
);
