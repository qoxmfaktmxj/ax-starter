import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import {
  issueFinanceCredit,
  readFinanceCredits,
} from "@/packages/server/finance/credits";
export const GET = workspaceRoute("GET", (ctx) => readFinanceCredits(ctx));
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  issueFinanceCredit(ctx, body),
);
