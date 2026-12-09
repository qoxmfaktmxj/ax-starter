import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { postPurchaseInvoice } from "@/packages/server/finance/settlements";

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  postPurchaseInvoice(ctx, body),
);
