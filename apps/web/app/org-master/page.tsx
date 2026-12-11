"use client";

import { useState, type FormEvent } from "react";
import type { Department } from "@/packages/contracts/org-master";
import type { OrgChart } from "@/packages/contracts/reorganization";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import { leaveWorkspace } from "../leaveWorkspace";
import { Corporations } from "./Corporations";
import { OrgChartTree } from "./OrgChartTree";
import { Reorganizations } from "./Reorganizations";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import {
  FetchState,
  PurchaseShell,
  useMutation,
} from "../purchasing/Workspace";
import "./org-master.css";

function hierarchy(departments: Department[]) {
  const byParent = new Map<string | null, Department[]>();
  const ids = new Set(departments.map((department) => department.id));
  for (const department of departments) {
    const parent = ids.has(department.parentId ?? "")
      ? department.parentId
      : null;
    const siblings = byParent.get(parent) ?? [];
    siblings.push(department);
    byParent.set(parent, siblings);
  }
  return byParent;
}

function DepartmentTree({
  departments,
  selected,
  choose,
}: {
  departments: Department[];
  selected: string | null;
  choose: (id: string) => void;
}) {
  const { t } = useLanguage();
  const children = hierarchy(departments);
  const seen = new Set<string>();
  function render(department: Department): React.JSX.Element | null {
    if (seen.has(department.id)) return null;
    seen.add(department.id);
    const nested = (children.get(department.id) ?? [])
      .map(render)
      .filter(Boolean);
    return (
      <li key={department.id}>
        <button
          type="button"
          className="orgMasterBranch"
          aria-pressed={selected === department.id}
          onClick={() => choose(department.id)}
        >
          <strong>{department.name}</strong>
          <span>{department.code}</span>
          <span>
            {formatMessage(t("직접 소속 {0}명"), [
              department.directEmployeeCount,
            ])}
          </span>
        </button>
        {nested.length > 0 && <ul>{nested}</ul>}
      </li>
    );
  }
  const roots = (children.get(null) ?? []).map(render);
  const unplaced = departments
    .filter((department) => !seen.has(department.id))
    .map(render);
  return (
    <ul className="orgMasterTree">
      {roots}
      {unplaced}
    </ul>
  );
}

function EditDepartment({
  department,
  departments,
  saved,
  locked,
}: {
  department?: Department;
  departments: Department[];
  saved: (id: string) => void;
  locked: boolean;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [dirty, setDirty] = useState(false);
  usePurchaseDraft({ dirty, busy: mutation.busy });
  const parents = new Map(departments.map((row) => [row.id, row.parentId]));
  const choices = departments.filter((row) => {
    const seen = new Set(department ? [department.id] : []);
    for (
      let id: string | null = row.id;
      id !== null;
      id = parents.get(id) ?? null
    ) {
      if (seen.has(id)) return false;
      seen.add(id);
    }
    return true;
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void mutation.run(async () => {
      const result = await mutation.send<{ id: string }>("/api/org-master", {
        id: department?.id ?? null,
        rowVersion: department?.rowVersion ?? null,
        code: fields.get("code"),
        name: fields.get("name"),
        parentId: fields.get("parentId") || null,
      });
      saved(result.id);
    });
  }
  return (
    <GridPanel title={department ? "부서 수정" : "부서 등록"}>
      <form
        className="orgMasterForm"
        onChange={() => setDirty(true)}
        onSubmit={submit}
      >
        {locked && (
          <p role="status">
            {t(
              "기준일 조직도를 보는 동안에는 부서를 등록하거나 수정할 수 없습니다. 현재 조직도로 돌아가면 입력할 수 있습니다.",
            )}
          </p>
        )}
        <TextField
          name="code"
          label="부서 코드"
          maxLength={20}
          pattern="[A-Z0-9_\\-]{1,20}"
          required
          disabled={locked}
          defaultValue={department?.code}
          hint="영문 대문자, 숫자, 밑줄, 하이픈을 사용할 수 있습니다."
        />
        <TextField
          name="name"
          label="부서 이름"
          maxLength={120}
          required
          disabled={locked}
          defaultValue={department?.name}
        />
        <div className="orgMasterField">
          <label htmlFor="org-master-parent">{t("상위 부서")}</label>
          <select
            id="org-master-parent"
            name="parentId"
            disabled={locked}
            defaultValue={department?.parentId ?? ""}
          >
            <option value="">{t("최상위 부서")}</option>
            {choices.map((row) => (
              <option key={row.id} value={row.id}>
                {row.code} / {row.name}
              </option>
            ))}
          </select>
        </div>
        {mutation.error && (
          <p className="inboxError" role="alert">
            {t(mutation.error)}
          </p>
        )}
        <ActionButton
          primary
          pending={mutation.busy}
          pendingLabel={t("저장 중")}
          type="submit"
          disabled={locked}
        >
          {t("저장")}
        </ActionButton>
      </form>
    </GridPanel>
  );
}

function DatedChart({ asOf }: { asOf: string }) {
  const remote = useRemote<OrgChart>(
    "/api/org-master/chart?asOf=" + asOf,
    usePurchaseExpiry(),
  );
  if (!remote.data) return <FetchState {...remote} />;
  return <OrgChartTree nodes={remote.data.departments} label="기준일 조직도" />;
}

function OrgMaster() {
  const { t } = useLanguage();
  const [asOf, setAsOf] = useState("");
  const navigate = usePurchaseNavigation();
  const unauthorized = usePurchaseExpiry();
  const remote = useRemote<Department[]>("/api/org-master", unauthorized);
  const [id, setId] = useState<string | null>(null);
  const [notice, setNotice] = useState(false);
  const departments = remote.data;
  if (!departments) return <FetchState {...remote} />;
  const department = departments.find((item) => item.id === id);
  function choose(next: string | null) {
    if (next !== id)
      navigate(() => {
        setId(next);
        setNotice(false);
      });
  }
  function saved(next: string) {
    setId(next);
    setNotice(true);
    remote.reload();
  }
  return (
    <>
      <div className="orgMasterActions">
        <ActionButton onClick={() => choose(null)}>{t("새 부서")}</ActionButton>
        <ActionButton
          onClick={() =>
            navigate(() => {
              setNotice(false);
              remote.reload();
            })
          }
        >
          {t("새로고침")}
        </ActionButton>
        <ActionButton
          onClick={() => navigate(() => leaveWorkspace("/organization"))}
        >
          {t("책임자/계정 연결")}
        </ActionButton>
      </div>
      {notice && (
        <p role="status" className="inboxNotice">
          {t("부서 정보를 저장했습니다.")}
        </p>
      )}
      <div className="orgMasterColumns">
        <GridPanel title="조직도">
          <div className="orgMasterForm">
            <TextField
              type="date"
              label="조회 기준일"
              value={asOf}
              hint="비우면 현재 조직도를 수정할 수 있습니다. 기준일 조직도는 예약한 개편안을 반영해 조회만 합니다."
              onChange={(event) => setAsOf(event.target.value)}
            />
            {asOf && (
              <ActionButton onClick={() => setAsOf("")}>
                {t("현재 조직도")}
              </ActionButton>
            )}
          </div>
          {asOf ? (
            <DatedChart asOf={asOf} />
          ) : departments.length ? (
            <DepartmentTree
              departments={departments}
              selected={id}
              choose={choose}
            />
          ) : (
            <p className="orgMasterMessage">{t("등록된 부서가 없습니다.")}</p>
          )}
        </GridPanel>
        <EditDepartment
          key={department?.id ?? "new"}
          department={department}
          departments={departments}
          saved={saved}
          locked={Boolean(asOf)}
        />
      </div>
    </>
  );
}

function DirectoryViews() {
  const [view, setView] = useState("부서");
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  return (
    <>
      <div className="orgMasterActions">
        {["부서", "법인 기준", "부서 법인 소속", "조직개편안"].map((label) => (
          <ActionButton
            key={label}
            aria-pressed={label === view}
            primary={label === view}
            onClick={() => {
              if (label !== view) navigate(() => setView(label));
            }}
          >
            {t(label)}
          </ActionButton>
        ))}
      </div>
      {view === "부서" ? (
        <OrgMaster />
      ) : view === "조직개편안" ? (
        <Reorganizations />
      ) : (
        <Corporations key={view} assignment={view === "부서 법인 소속"} />
      )}
    </>
  );
}
export default function Page() {
  return (
    <PurchaseShell
      currentHref="/org-master"
      title="조직 기준관리"
      permission="org.master.manage"
    >
      <DirectoryViews />
    </PurchaseShell>
  );
}
