import { workspaceRoute } from "../../approval-http";
import { readPayrollPayout } from "@/packages/server/payroll/payout";

export const GET = workspaceRoute("GET", (ctx, request) =>
  readPayrollPayout(ctx, new URL(request.url).searchParams),
);
