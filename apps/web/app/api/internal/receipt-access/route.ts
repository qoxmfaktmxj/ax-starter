import { workspaceRoute } from "@/apps/web/app/api/approval-http";
import { receiptReadAccess } from "@/packages/server/purchasing/service";
import { receiptPage } from "@/packages/server/purchasing/receipt-page";

export const GET = workspaceRoute("GET", (ctx, request) =>
  receiptReadAccess(ctx, receiptPage(request)),
);
