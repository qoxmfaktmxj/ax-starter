import { workspaceRoute } from "../../../approval-http";
import { closeWorkRegime } from "@/packages/server/attendance/regimes";

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  closeWorkRegime(ctx, body),
);
