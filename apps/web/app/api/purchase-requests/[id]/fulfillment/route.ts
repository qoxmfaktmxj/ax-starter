import { documentRoute } from "@/apps/web/app/api/approval-http";
import { fulfillOrder } from "@/packages/server/purchasing/service";
export const POST = documentRoute("POST", fulfillOrder);
