import { workspaceRoute } from "../../../approval-http";
import { applyLeaveAccrual } from "@/packages/server/leave/accrual";
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  applyLeaveAccrual(ctx, body),
);
