import { workspaceRoute } from "../approval-http";
import { readPayroll, writePayroll } from "@/packages/server/payroll/service";

export const GET = workspaceRoute("GET", (ctx, request) =>
  readPayroll(ctx, new URL(request.url).searchParams),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  writePayroll(ctx, body),
);
