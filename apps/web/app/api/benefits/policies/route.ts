import { workspaceRoute } from "../../approval-http";
import { saveBenefitPolicy } from "@/packages/server/benefits/service";

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  saveBenefitPolicy(ctx, body),
);
