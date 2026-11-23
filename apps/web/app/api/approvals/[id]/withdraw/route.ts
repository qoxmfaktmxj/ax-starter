import { documentRoute } from "@/apps/web/app/api/approval-http";
import { transitionApproval } from "@/packages/server/approvals/service";
export const POST = documentRoute("POST", (ctx, id, body) =>
  transitionApproval(ctx, id, "withdraw", body),
);
