import { cookies } from "next/headers";
import { readLanguage, languageCookie } from "@/packages/ui/i18n/language";
import { loadWorkspaceHome } from "./home/loadWorkspaceHome";
import WorkspaceHome from "./home/WorkspaceHome";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ system?: string }>;
}) {
  const params = await searchParams;
  const system =
    params.system === "hr" || params.system === "erp"
      ? params.system
      : undefined;
  const home = await loadWorkspaceHome(!system);
  if (!home) {
    const english =
      readLanguage((await cookies()).get(languageCookie)?.value) === "en";
    return (
      <main className="workspaceAuth">
        <p role="alert">
          {english
            ? "You cannot access this workspace account."
            : "업무 계정에 접근할 수 없습니다."}
        </p>
        <a href="/login">{english ? "Go to sign in" : "로그인으로 이동"}</a>
      </main>
    );
  }
  return <WorkspaceHome {...home} system={system} />;
}
