import { workspaceRoute } from "../approval-http";
import {
  readPerformance,
  writePerformance,
} from "@/packages/server/performance/service";

export const GET = workspaceRoute("GET", (ctx, request) =>
  readPerformance(ctx, new URL(request.url).searchParams),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  writePerformance(ctx, body),
);
