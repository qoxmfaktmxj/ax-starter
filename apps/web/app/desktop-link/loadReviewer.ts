import "server-only";
import { headers } from "next/headers";
import { getDesktopReviewer } from "@/packages/server/auth/auth";

export async function loadReviewer() {
  return getDesktopReviewer(await headers());
}
