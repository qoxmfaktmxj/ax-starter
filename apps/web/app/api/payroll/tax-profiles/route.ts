import { workspaceRoute } from "../../approval-http";
import {
  readPayrollTaxProfiles,
  writePayrollTaxProfile,
} from "@/packages/server/payroll-tax-profiles/service";
export const GET = workspaceRoute("GET", (ctx, req) =>
  readPayrollTaxProfiles(ctx, new URL(req.url).searchParams),
);
export const POST = workspaceRoute("POST", (ctx, _req, body) =>
  writePayrollTaxProfile(ctx, body),
);
