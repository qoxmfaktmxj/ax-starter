import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { postFinanceJournal } from "@/packages/server/finance/service";

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  postFinanceJournal(ctx, body),
);
