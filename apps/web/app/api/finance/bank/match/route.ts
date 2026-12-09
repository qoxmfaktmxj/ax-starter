import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import {
  findFinanceBankCandidates,
  matchFinanceBankTransaction,
} from "@/packages/server/finance/bank";

export const GET = workspaceRoute("GET", (ctx, request) =>
  findFinanceBankCandidates(
    ctx,
    Object.fromEntries(new URL(request.url).searchParams),
  ),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  matchFinanceBankTransaction(ctx, body),
);
