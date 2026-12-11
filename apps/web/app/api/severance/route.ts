import { workspaceRoute } from "../approval-http";
import {
  changeSeverance,
  readSeverance,
} from "@/packages/server/retirement/severance";

export const GET = workspaceRoute("GET", (ctx, request) => {
  const params = new URL(request.url).searchParams;
  return readSeverance(ctx, params.get("caseId"), {
    q: params.get("q"),
    page: params.get("page"),
  });
});
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  changeSeverance(ctx, body),
);
