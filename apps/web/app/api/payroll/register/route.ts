import { workspaceRoute } from "../../approval-http";
import { readPayrollRegister } from "@/packages/server/payroll/service";

export const GET = workspaceRoute("GET", (ctx, request) =>
  readPayrollRegister(ctx, new URL(request.url).searchParams),
);
