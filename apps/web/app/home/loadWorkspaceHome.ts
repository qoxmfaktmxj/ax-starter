import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import {
  ApiError,
  resolveRequestContext,
} from "@/packages/server/auth/context";
import { workspaceHome } from "@/packages/server/home/workspace";

export async function loadWorkspaceHome(includeApprovals: boolean) {
  try {
    return await workspaceHome(
      await resolveRequestContext(await headers()),
      includeApprovals,
    );
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 401) redirect("/login");
      if (error.status === 403) return null;
    }
    throw error;
  }
}
