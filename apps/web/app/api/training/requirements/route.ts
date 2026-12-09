import { workspaceRoute } from "../../approval-http";
import {
  assignRequiredTraining,
  getRequiredTraining,
} from "@/packages/server/training/requirements";

export const GET = workspaceRoute("GET", (ctx, request) =>
  getRequiredTraining(ctx, new URL(request.url).searchParams),
);
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  assignRequiredTraining(ctx, body),
);
