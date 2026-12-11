import { documentRoute } from "@/apps/web/app/api/approval-http";
import { applyRfqCommand, rfqDetail } from "@/packages/server/purchasing/rfq";

export const GET = documentRoute("GET", (ctx, id) => rfqDetail(ctx, id));
export const POST = documentRoute("POST", applyRfqCommand);
