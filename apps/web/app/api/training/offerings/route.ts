import { workspaceRoute } from "../../approval-http";
import { saveTrainingOffering } from "@/packages/server/training/service";

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  saveTrainingOffering(ctx, body),
);
