import { z } from "zod";
import {
  openLotTracking,
  readLotWorkspace,
} from "@/packages/server/manufacturing/lot";
import { workspaceRoute } from "../../approval-http";

export const GET = workspaceRoute("GET", (ctx, request) => {
  const query = new URL(request.url).searchParams;
  return readLotWorkspace(
    ctx,
    z.uuid().nullable().parse(query.get("orgId")),
    z.uuid().nullable().parse(query.get("lotId")),
  );
});
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  openLotTracking(ctx, body),
);
