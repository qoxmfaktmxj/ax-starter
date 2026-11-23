import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import {
  getPolicies,
  publishPolicy,
} from "@/packages/server/approvals/policies";
export const GET = workspaceRoute("GET", (ctx) => getPolicies(ctx));
export const POST = workspaceRoute("POST", (ctx, _, body) =>
  publishPolicy(ctx, body),
);
