import type { ComponentProps } from "react";
import { useSearchParams } from "react-router-dom";
import {
  WorkspaceAccess,
  WorkspacePending,
} from "@/packages/ui/workspace/WorkspaceAccess";
import WorkspaceHome from "../web/app/home/WorkspaceHome";
import { useRemote } from "@/packages/ui/request";

export default function Home() {
  const [params] = useSearchParams();
  const system = params.get("system");
  const home =
    useRemote<Omit<ComponentProps<typeof WorkspaceHome>, "system">>(
      "/api/home",
    );
  if (!home.data && !home.error) return <WorkspacePending />;
  if (!home.data)
    return (
      <WorkspaceAccess
        error={
          home.status === 403 ? "업무 계정에 접근할 수 없습니다." : home.error
        }
      />
    );
  return (
    <WorkspaceHome
      {...home.data}
      system={system === "hr" || system === "erp" ? system : undefined}
    />
  );
}
