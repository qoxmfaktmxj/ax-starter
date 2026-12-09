import { workspaceRoute } from "../../approval-http";
import {
  changeCorporation,
  readCorporations,
} from "@/packages/server/org-master/corporations";

export const GET = workspaceRoute("GET", (ctx, request) =>
  readCorporations(ctx, new URL(request.url).searchParams),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  changeCorporation(ctx, body),
);
