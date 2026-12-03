import "server-only";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { myProfile } from "@/packages/server/organization/my-profile";
import {
  ApiError,
  resolveRequestContext,
} from "@/packages/server/auth/context";

export async function loadMyProfile() {
  try {
    return await myProfile(await resolveRequestContext(await headers()));
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) redirect("/login");
    if (error instanceof ApiError && error.status === 403) return null;
    throw error;
  }
}

export type MyProfile = Awaited<ReturnType<typeof loadMyProfile>>;
