import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import {
  purchaseWorkspace,
  savePurchaseDraft,
} from "@/packages/server/purchasing/service";
export const GET = workspaceRoute("GET", (ctx) => purchaseWorkspace(ctx));
export const POST = workspaceRoute("POST", (ctx, _, body) =>
  savePurchaseDraft(ctx, body),
);
