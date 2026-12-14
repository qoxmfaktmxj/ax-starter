import "server-only";
import type { MyProfile } from "@/packages/contracts/my-profile";
import { loadApi } from "../loadApi";

export function loadMyProfile() {
  return loadApi<MyProfile>("/api/my-profile/view");
}
