import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { receiptPage } from "@/packages/server/purchasing/receipt-page";
import {
  postPurchaseReturn,
  purchaseReturnWorkspace,
} from "@/packages/server/purchasing/returns";

export const GET = workspaceRoute("GET", (ctx, request) =>
  purchaseReturnWorkspace(ctx, receiptPage(request)),
);
export const POST = workspaceRoute("POST", (ctx, _, body) =>
  postPurchaseReturn(ctx, body),
);
