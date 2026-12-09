import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import {
  financeSettlementHistory,
  settleFinanceItem,
} from "@/packages/server/finance/settlements";

export const GET = workspaceRoute("GET", (ctx, request) =>
  financeSettlementHistory(ctx, new URL(request.url).searchParams.get("id")),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  settleFinanceItem(ctx, body),
);
