import { z } from "zod";
import {
  executeMaintenance,
  readMaintenance,
} from "@/packages/server/maintenance/service";
import { workspaceRoute } from "../approval-http";

export const GET = workspaceRoute("GET", (ctx, request) =>
  readMaintenance(
    ctx,
    z.uuid().nullable().parse(new URL(request.url).searchParams.get("orgId")),
  ),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  executeMaintenance(ctx, body),
);
