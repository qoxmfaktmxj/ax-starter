import { z } from "zod";
import { workspaceRoute } from "../../approval-http";
import {
  executePlanning,
  readPlanning,
} from "@/packages/server/manufacturing/planning";

export const GET = workspaceRoute("GET", (ctx, request) =>
  readPlanning(
    ctx,
    z.uuid().parse(new URL(request.url).searchParams.get("orgId")),
  ),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  executePlanning(ctx, body),
);
