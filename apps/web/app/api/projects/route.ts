import { workspaceRoute } from "../approval-http";
import {
  applyProjectCommand,
  projectsWorkspace,
} from "@/packages/server/projects/service";

export const GET = workspaceRoute("GET", (ctx, request) =>
  projectsWorkspace(ctx, Object.fromEntries(new URL(request.url).searchParams)),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  applyProjectCommand(ctx, body),
);
