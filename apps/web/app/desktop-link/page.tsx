import { DesktopConsent } from "./DesktopConsent";
import { loadReviewer } from "./loadReviewer";

export default async function DesktopLinkPage() {
  return <DesktopConsent reviewer={await loadReviewer()} />;
}
