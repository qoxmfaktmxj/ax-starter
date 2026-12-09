import { z } from "zod";
import {
  openInventoryValuation,
  readInventoryValuation,
} from "@/packages/server/manufacturing/valuation";
import { workspaceRoute } from "../../approval-http";

export const GET = workspaceRoute("GET", (ctx, request) => {
  const query = new URL(request.url).searchParams;
  const orgId = z.uuid().nullable().parse(query.get("orgId"));
  const page = z.coerce
    .number()
    .int()
    .min(1)
    .max(10_000)
    .parse(query.get("page") ?? 1);
  return readInventoryValuation(ctx, orgId, page);
});

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  openInventoryValuation(ctx, body),
);
