import { z } from "zod";
import { readSalesReturnWorkspace } from "@/packages/server/sales/service";
import { workspaceRoute } from "../../approval-http";

const querySchema = z.object({ orgId: z.uuid(), deliveryId: z.uuid() });
export const GET = workspaceRoute("GET", (ctx, request) => {
  const { orgId, deliveryId } = querySchema.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  return readSalesReturnWorkspace(ctx, orgId, deliveryId);
});
