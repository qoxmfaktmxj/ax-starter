import { z } from "zod";
import { readLotOptions } from "@/packages/server/manufacturing/lot";
import { workspaceRoute } from "../../../approval-http";

const querySchema = z.discriminatedUnion("purpose", [
  z.object({ purpose: z.literal("manufacturing"), orgId: z.uuid() }),
  z.object({
    purpose: z.literal("sales"),
    orgId: z.uuid(),
    sourceId: z.uuid(),
    warehouseId: z.uuid(),
    itemIds: z
      .string()
      .transform((value) => value.split(","))
      .pipe(z.array(z.uuid()).min(1).max(20))
      .optional(),
  }),
  z.object({
    purpose: z.enum(["subcontractSend", "subcontractReceive"]),
    orgId: z.uuid(),
    orderId: z.uuid(),
  }),
]);
export const GET = workspaceRoute("GET", (ctx, request) => {
  const values = Object.fromEntries(new URL(request.url).searchParams);
  const query = querySchema.parse({ purpose: "manufacturing", ...values });
  return readLotOptions(ctx, query.orgId, query);
});
