import { z } from "zod";
import {
  executeNonconformance,
  readNonconformances,
} from "@/packages/server/manufacturing/nonconformance";
import { workspaceRoute } from "../../approval-http";

export const GET = workspaceRoute("GET", (ctx, request) =>
  readNonconformances(
    ctx,
    z.uuid().nullable().parse(new URL(request.url).searchParams.get("orgId")),
  ),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  executeNonconformance(ctx, body),
);
