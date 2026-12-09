import { workspaceRoute } from "../../approval-http";
import { readWithholdingQuote } from "@/packages/server/payroll/withholding";

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  readWithholdingQuote(ctx, body),
);
