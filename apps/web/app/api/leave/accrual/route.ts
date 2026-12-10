import { workspaceRoute } from "../../approval-http";
import { readLeaveAccrual } from "@/packages/server/leave/accrual";
export const GET = workspaceRoute("GET", (ctx, request) =>
  readLeaveAccrual(ctx, new URL(request.url).searchParams),
);
