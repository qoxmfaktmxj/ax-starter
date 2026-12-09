import { workspaceRoute } from "../approval-http";
import { readTraining } from "@/packages/server/training/service";

export const GET = workspaceRoute("GET", (ctx) => readTraining(ctx));
