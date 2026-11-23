import { documentRoute } from "@/apps/web/app/api/approval-http";
import { reviewPurchase } from "@/packages/server/purchasing/service";
export const GET = documentRoute("GET", reviewPurchase);
