import { workspaceRoute } from "../approval-http";
import {
  applySalesCommand,
  salesWorkspace,
} from "@/packages/server/sales/service";

export const GET = workspaceRoute("GET", (ctx, request) =>
  salesWorkspace(ctx, Object.fromEntries(new URL(request.url).searchParams)),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  applySalesCommand(ctx, body),
);
