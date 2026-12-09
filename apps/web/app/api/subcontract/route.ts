import { workspaceRoute } from "../approval-http";
import {
  applySubcontractCommand,
  subcontractWorkspace,
} from "@/packages/server/subcontract/service";

export const GET = workspaceRoute("GET", (ctx, request) =>
  subcontractWorkspace(
    ctx,
    Object.fromEntries(new URL(request.url).searchParams),
  ),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  applySubcontractCommand(ctx, body),
);
