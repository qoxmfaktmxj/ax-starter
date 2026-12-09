import { workspaceRoute } from "../../approval-http";
import { saveTrainingCourse } from "@/packages/server/training/service";

export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  saveTrainingCourse(ctx, body),
);
