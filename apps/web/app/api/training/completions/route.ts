import { workspaceRoute } from "../../approval-http";
import { recordTrainingCompletion } from "@/packages/server/training/requirements";

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  recordTrainingCompletion(ctx, body),
);
