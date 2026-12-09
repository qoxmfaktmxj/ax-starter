import { workspaceRoute } from "../approval-http";
import {
  listDepartments,
  saveDepartment,
} from "@/packages/server/org-master/service";

export const GET = workspaceRoute("GET", (ctx) => listDepartments(ctx));
export const POST = workspaceRoute("POST", (ctx, _request, body) =>
  saveDepartment(ctx, body),
);
