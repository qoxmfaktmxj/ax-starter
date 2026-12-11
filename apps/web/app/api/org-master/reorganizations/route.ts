import { workspaceRoute } from "../../approval-http";
import {
  changeReorganization,
  readReorganizations,
} from "@/packages/server/org-master/reorganization";

export const GET = workspaceRoute("GET", (ctx, request) =>
  readReorganizations(ctx, new URL(request.url).searchParams),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  changeReorganization(ctx, body),
);
