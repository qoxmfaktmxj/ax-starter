import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import {
  financeBankWorkspace,
  saveFinanceBankTransaction,
} from "@/packages/server/finance/bank";

export const GET = workspaceRoute("GET", (ctx, request) =>
  financeBankWorkspace(
    ctx,
    Object.fromEntries(new URL(request.url).searchParams),
  ),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  saveFinanceBankTransaction(ctx, body),
);
