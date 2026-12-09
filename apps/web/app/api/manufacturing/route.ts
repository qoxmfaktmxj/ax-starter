import { z } from "zod";
import { workspaceRoute } from "../approval-http";
import {
  executeManufacturing,
  manufacturingSnapshot,
} from "@/packages/server/manufacturing/service";

const query = z.object({
  orgId: z.uuid().nullable(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
});

export const GET = workspaceRoute("GET", (ctx, request) => {
  const params = new URL(request.url).searchParams;
  const { orgId, page } = query.parse({
    orgId: params.get("orgId"),
    page: params.get("page") ?? undefined,
  });
  return manufacturingSnapshot(ctx, orgId, page);
});

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  executeManufacturing(ctx, body),
);
