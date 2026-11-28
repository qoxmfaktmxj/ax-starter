import { loadWorkspaceHome } from "./home/loadWorkspaceHome";
import WorkspaceHome from "./home/WorkspaceHome";

export default async function Home({
  searchParams,
}: {
  searchParams: Promise<{ system?: string }>;
}) {
  const home = await loadWorkspaceHome();
  if (!home) {
    return (
      <main className="workspaceAuth">
        <p role="alert">업무 계정에 접근할 수 없습니다.</p>
        <a href="/login">로그인으로 이동</a>
      </main>
    );
  }
  const { system } = await searchParams;
  return (
    <WorkspaceHome
      {...home}
      system={system === "hr" || system === "erp" ? system : undefined}
    />
  );
}
