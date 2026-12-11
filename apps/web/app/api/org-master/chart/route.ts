import { workspaceRoute } from "../../approval-http";
import { readOrgChart } from "@/packages/server/org-master/reorganization";

export const GET = workspaceRoute("GET", (ctx, request) =>
  readOrgChart(ctx, new URL(request.url).searchParams),
);
