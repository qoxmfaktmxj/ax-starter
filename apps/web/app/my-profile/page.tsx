import { loadMyProfile } from "./loadMyProfile";
import { ProfileView } from "./ProfileView";

export default async function MyProfilePage() {
  return <ProfileView data={await loadMyProfile()} />;
}
