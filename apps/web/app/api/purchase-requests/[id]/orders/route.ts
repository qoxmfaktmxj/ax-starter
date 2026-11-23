import { documentRoute } from "@/apps/web/app/api/approval-http";
import { orderSource, makeOrder } from "@/packages/server/purchasing/service";
export const GET = documentRoute("GET", orderSource);
export const POST = documentRoute("POST", makeOrder);
