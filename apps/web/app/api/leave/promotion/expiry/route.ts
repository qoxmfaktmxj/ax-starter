import { workspaceRoute } from "../../../approval-http";
import { readLeaveExpiryBasis } from "@/packages/server/leave/promotion";
export const GET = workspaceRoute("GET", (ctx, request) =>
  readLeaveExpiryBasis(ctx, new URL(request.url).searchParams),
);
