import { workspaceRoute } from "../approval-http";
import {
  readBenefits,
  submitBenefit,
} from "@/packages/server/benefits/service";

export const GET = workspaceRoute("GET", (ctx, request) => {
  const { searchParams } = new URL(request.url);
  return readBenefits(
    ctx,
    searchParams.get("historyPage"),
    searchParams.get("inboxPage"),
  );
});
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  submitBenefit(ctx, body),
);
