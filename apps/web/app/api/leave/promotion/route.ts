import { workspaceRoute } from "../../approval-http";
import {
  changeLeavePromotion,
  readLeavePromotion,
} from "@/packages/server/leave/promotion";
export const GET = workspaceRoute("GET", (ctx, request) =>
  readLeavePromotion(ctx, new URL(request.url).searchParams),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  changeLeavePromotion(ctx, body),
);
