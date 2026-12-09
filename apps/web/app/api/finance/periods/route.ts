import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import {
  readFinancePeriod,
  reviewFinancePeriod,
} from "@/packages/server/finance/periods";

export const GET = workspaceRoute("GET", (ctx, request) =>
  readFinancePeriod(ctx, new URL(request.url).searchParams.get("month")),
);

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  reviewFinancePeriod(ctx, body),
);
