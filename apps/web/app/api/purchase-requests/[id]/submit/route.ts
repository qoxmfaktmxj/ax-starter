import { documentRoute } from "@/apps/web/app/api/approval-http";
import { submitPurchase } from "@/packages/server/purchasing/service";
export const POST = documentRoute("POST", submitPurchase);
