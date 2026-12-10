import { workspaceRoute } from "../../../approval-http";
import { reviewLeaveAccrual } from "@/packages/server/leave/accrual";
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  reviewLeaveAccrual(ctx, body),
);
