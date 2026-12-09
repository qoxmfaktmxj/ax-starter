import { workspaceRoute } from "../approval-http";
import { assetView, writeAsset } from "@/packages/server/assets/service";
export const GET = workspaceRoute("GET", (ctx, request) =>
  assetView(ctx, new URL(request.url).searchParams.get("page")),
);
export const POST = workspaceRoute("POST", (ctx, _req, body) =>
  writeAsset(ctx, body),
);
