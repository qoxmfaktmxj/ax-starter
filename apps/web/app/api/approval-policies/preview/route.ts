import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { previewPolicy } from "@/packages/server/approvals/policies";
export const POST = workspaceRoute("POST", (ctx, _, body) =>
  previewPolicy(ctx, body),
);
