import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { financeOpenItemList } from "@/packages/server/finance/settlements";

export const GET = workspaceRoute("GET", (ctx, request) =>
  financeOpenItemList(
    ctx,
    Object.fromEntries(new URL(request.url).searchParams),
  ),
);
