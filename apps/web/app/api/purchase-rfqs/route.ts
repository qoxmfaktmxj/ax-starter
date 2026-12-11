import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { receiptPage } from "@/packages/server/purchasing/receipt-page";
import { createRfq, rfqWorkspace } from "@/packages/server/purchasing/rfq";

export const GET = workspaceRoute("GET", (ctx, request) =>
  rfqWorkspace(ctx, receiptPage(request)),
);
export const POST = workspaceRoute("POST", (ctx, _, body) =>
  createRfq(ctx, body),
);
