"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  RetirementCommand,
  RetirementOverview,
} from "@/packages/contracts/retirement";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  SearchPanel,
  TextField,
  WorkspaceShell,
} from "@/packages/ui/workspace/Workspace";
import { clientUuid } from "../clientUuid";
import {
  availableShortcuts,
  canSeeSeverance,
  groupwareMenu,
} from "../home/navigation";
import { leaveWorkspace } from "../leaveWorkspace";
import { useDiscardGuard } from "../useDiscardGuard";
import { scopeLabel, useWorkspaceUser } from "../useWorkspaceUser";
import "./retirement.css";

type WithoutRequest<T> = T extends RetirementCommand
  ? Omit<T, "requestId">
  : never;
type Command = WithoutRequest<RetirementCommand>;
type Selection = { employee: string; caseId: string; page: number };
const empty: Selection = { employee: "", caseId: "", page: 1 };
const statuses = {
  DRAFT: "진행 중",
  CONFIRMED: "퇴직 확정",
  CANCELLED: "취소",
};

async function overview(
  query: Selection,
  signal?: AbortSignal,
): Promise<RetirementOverview> {
  const params = new URLSearchParams({
    employee: query.employee,
    page: String(query.page),
  });
  if (query.caseId) params.set("caseId", query.caseId);
  const response = await fetch("/api/retirement?" + params, {
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw new Error(
      (await response.json()).message ?? "퇴직 내역을 조회하지 못했습니다.",
    );
  return response.json();
}

export default function RetirementPage() {
  const { t } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  const allowed =
    me?.permissions.includes("retirement.manage") && me.dataScope === "ALL";
  const [query, setQuery] = useState(empty);
  const [data, setData] = useState<RetirementOverview>();
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dirty, setDirty] = useState(false);
  const [formRevision, setFormRevision] = useState(0);
  const [confirmation, setConfirmation] = useState<"confirm" | "cancel" | null>(
    null,
  );
  const lastRequest = useRef<{ payload: string; id: string } | null>(null);
  const returnFocus = useRef<HTMLDivElement>(null);
  const guard = useDiscardGuard(
    dirty,
    saving || loading,
    returnFocus,
    () => void leaveWorkspace("/login"),
  );
  const selected = data?.selected;
  const busy = loading || saving || guard.leaving;

  useEffect(() => {
    if (!allowed) return;
    const controller = new AbortController();
    overview(empty, controller.signal)
      .then(setData)
      .catch((failure) => {
        if (!controller.signal.aborted) setError(failure.message);
      });
    return () => controller.abort();
  }, [allowed]);

  async function load(next: Selection) {
    setLoading(true);
    setError("");
    try {
      const result = await overview(next);
      setData(result);
      setQuery(next);
      return true;
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "퇴직 내역을 조회하지 못했습니다.",
      );
      return false;
    } finally {
      setLoading(false);
    }
  }

  function select(next: Selection) {
    guard.request(async () => {
      setNotice("");
      setConfirmation(null);
      if (await load(next)) resetForms();
    });
  }

  function resetForms() {
    setDirty(false);
    setFormRevision((revision) => revision + 1);
  }

  async function save(command: Command, form?: HTMLFormElement) {
    if (busy) return;
    setSaving(true);
    setError("");
    setNotice("");
    const payload = JSON.stringify(command);
    if (lastRequest.current?.payload !== payload)
      lastRequest.current = { payload, id: clientUuid() };
    try {
      const response = await fetch("/api/retirement", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...command, requestId: lastRequest.current.id }),
      });
      if (!response.ok)
        throw new Error(
          (await response.json()).message ?? "퇴직 내역을 저장하지 못했습니다.",
        );
      const result = (await response.json()) as { id: string };
      lastRequest.current = null;
      if (form) {
        form.reset();
        setDirty(false);
      }
      setConfirmation(null);
      setNotice(
        command.action === "confirm"
          ? "퇴직을 확정했습니다."
          : "퇴직 내역을 저장했습니다.",
      );
      if (command.action !== "createItem")
        setData((previous) => previous && { ...previous, selected: null });
      await load(
        command.action === "createCase"
          ? { ...query, caseId: result.id, page: 1 }
          : query,
      );
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "퇴직 내역을 저장하지 못했습니다.",
      );
    } finally {
      setSaving(false);
    }
  }

  function submit(
    event: FormEvent<HTMLFormElement>,
    action: "createItem" | "createCase",
  ) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const field = (key: string) => String(fields.get(key) ?? "");
    const command =
      action === "createItem"
        ? ({
            action,
            code: field("code"),
            title: field("title"),
            required: fields.has("required"),
          } as const)
        : ({
            action,
            employeeId: field("employeeId"),
            date: field("date"),
            reason: field("reason"),
          } as const);
    void save(command, event.currentTarget);
  }

  if (!me)
    return (
      <p role={authError ? "alert" : "status"}>
        {t(authError || "업무 계정을 확인하고 있습니다.")}
      </p>
    );
  return (
    <WorkspaceShell
      scopeLabel={scopeLabel(me.dataScope)}
      onHome={() => guard.navigate("/")}
      onSignOut={guard.signOut}
      onNavigate={(href) => {
        if (href !== "/retirement") guard.navigate(href);
      }}
      menu={groupwareMenu(
        availableShortcuts(me.permissions, me),
        "/retirement",
      )}
    >
      <section className="workspaceMain retirementWorkspace">
        <header className="workspaceHeader">
          <h1>{t("퇴직 관리")}</h1>
        </header>
        {!allowed && <p role="alert">{t("퇴직을 관리할 권한이 없습니다.")}</p>}
        {(error || guard.error) && (
          <p role="alert">{t(error || guard.error)}</p>
        )}
        {error && (
          <ActionButton disabled={busy} onClick={() => select(query)}>
            {t("다시 조회")}
          </ActionButton>
        )}
        {notice && <p role="status">{t(notice)}</p>}
        {allowed && !data && !error && <p role="status">{t("조회 중")}</p>}
        {data && (
          <div
            className="retirementPanels"
            ref={returnFocus}
            tabIndex={-1}
            key={formRevision}
          >
            <GridPanel title="퇴직 체크리스트 기준">
              <form
                className="workspaceFilters"
                onChange={() => setDirty(true)}
                onSubmit={(event) => submit(event, "createItem")}
              >
                <TextField
                  label="코드"
                  name="code"
                  required
                  disabled={busy}
                  maxLength={20}
                  pattern={"[A-Za-z0-9_\\-]+"}
                />
                <TextField
                  label="항목명"
                  name="title"
                  required
                  disabled={busy}
                  maxLength={100}
                />
                <label className="retirementCheck">
                  <input
                    type="checkbox"
                    name="required"
                    defaultChecked
                    disabled={busy}
                  />
                  {t("필수")}
                </label>
                <ActionButton type="submit" primary disabled={busy}>
                  {t("기준 등록")}
                </ActionButton>
              </form>
              {data.items.length > 0 && (
                <ul className="retirementItems">
                  {data.items.map((item) => (
                    <li key={item.id}>
                      {item.title} ({item.code}) /{" "}
                      {t(item.required ? "필수" : "선택")}
                    </li>
                  ))}
                </ul>
              )}
            </GridPanel>
            <GridPanel title="퇴직 처리 등록">
              <SearchPanel
                pending={loading}
                disabled={busy}
                onSubmit={(event) => {
                  event.preventDefault();
                  select({ ...query, employee: search });
                }}
              >
                <TextField
                  label="사번/성명"
                  value={search}
                  required
                  maxLength={80}
                  onChange={(event) => setSearch(event.target.value)}
                />
              </SearchPanel>
              {query.employee &&
                (data.employees.length ? (
                  <form
                    className="workspaceFilters"
                    onChange={() => setDirty(true)}
                    onSubmit={(event) => submit(event, "createCase")}
                  >
                    <label>
                      {t("대상 사원")}
                      <select
                        name="employeeId"
                        required
                        defaultValue=""
                        disabled={busy}
                      >
                        <option value="">{t("선택하세요")}</option>
                        {data.employees.map((employee) => (
                          <option key={employee.id} value={employee.id}>
                            {employee.name} ({employee.employeeNo}) /{" "}
                            {employee.orgName}
                          </option>
                        ))}
                      </select>
                    </label>
                    <TextField
                      type="date"
                      label="퇴직일"
                      name="date"
                      required
                      disabled={busy}
                      defaultValue={data.today}
                    />
                    <TextField
                      label="퇴직 사유"
                      name="reason"
                      required
                      maxLength={300}
                      disabled={busy}
                    />
                    <ActionButton
                      type="submit"
                      primary
                      disabled={busy || !data.items.length}
                    >
                      {t("퇴직 처리 등록")}
                    </ActionButton>
                  </form>
                ) : (
                  <p className="workEmpty">{t("검색된 사원이 없습니다.")}</p>
                ))}
            </GridPanel>
            <GridPanel title="퇴직 이력">
              {data.cases.length ? (
                <>
                  <div className="workspaceFilters">
                    <label>
                      {t("퇴직 처리 건")}
                      <select
                        value={query.caseId}
                        disabled={busy}
                        onChange={(event) =>
                          select({ ...query, caseId: event.target.value })
                        }
                      >
                        <option value="">{t("선택하세요")}</option>
                        {data.cases.map((row) => (
                          <option key={row.id} value={row.id}>
                            {row.employeeName} ({row.employeeNo}) / {row.date} /{" "}
                            {t(statuses[row.status])}
                          </option>
                        ))}
                      </select>
                    </label>
                    <ActionButton
                      disabled={busy || query.page === 1}
                      onClick={() =>
                        select({ ...query, page: query.page - 1, caseId: "" })
                      }
                    >
                      {t("이전")}
                    </ActionButton>
                    <span>{query.page}</span>
                    <ActionButton
                      disabled={busy || !data.hasNextPage}
                      onClick={() =>
                        select({ ...query, page: query.page + 1, caseId: "" })
                      }
                    >
                      {t("다음")}
                    </ActionButton>
                  </div>
                  {selected && (
                    <div className="retirementDetail">
                      <p>
                        {selected.employeeName} ({selected.employeeNo}) /{" "}
                        {selected.orgName} / {selected.date} /{" "}
                        {t(statuses[selected.status])}
                      </p>
                      <p>
                        {t("퇴직 사유")} / {selected.reason}
                      </p>
                      {selected.status === "CONFIRMED" &&
                        me &&
                        canSeeSeverance(me.permissions, me) && (
                          <ActionButton
                            onClick={() =>
                              guard.navigate("/severance?caseId=" + selected.id)
                            }
                          >
                            {t("퇴직금 산정 열기")}
                          </ActionButton>
                        )}
                      <ul className="retirementItems">
                        {selected.items.map((item) => (
                          <li key={item.id}>
                            <label className="retirementCheck">
                              <input
                                type="checkbox"
                                checked={Boolean(item.checkedAt)}
                                disabled={busy || selected.status !== "DRAFT"}
                                onChange={(event) => {
                                  const checked = event.target.checked;
                                  guard.request(async () => {
                                    resetForms();
                                    await save({
                                      action: "checkItem",
                                      caseId: selected.id,
                                      rowVersion: selected.rowVersion,
                                      itemId: item.id,
                                      checked,
                                    });
                                  });
                                }}
                              />
                              {item.title} ({t(item.required ? "필수" : "선택")}
                              )
                            </label>
                          </li>
                        ))}
                      </ul>
                      {selected.status === "DRAFT" && (
                        <div className="retirementActions">
                          {confirmation ? (
                            <>
                              <p>
                                {t(
                                  confirmation === "confirm"
                                    ? "퇴직을 확정하면 연결된 업무 계정이 비활성화됩니다. 확정 후에는 취소할 수 없습니다."
                                    : "진행 중인 퇴직 처리 건을 취소합니다.",
                                )}
                              </p>
                              <ActionButton
                                disabled={busy}
                                onClick={() => setConfirmation(null)}
                              >
                                {t("계속 검토")}
                              </ActionButton>
                              <ActionButton
                                primary
                                disabled={busy}
                                onClick={() =>
                                  guard.request(async () => {
                                    resetForms();
                                    await save({
                                      action: confirmation,
                                      caseId: selected.id,
                                      rowVersion: selected.rowVersion,
                                    });
                                  })
                                }
                              >
                                {t(
                                  confirmation === "confirm"
                                    ? "퇴직 확정"
                                    : "처리 건 취소",
                                )}
                              </ActionButton>
                            </>
                          ) : (
                            <>
                              <ActionButton
                                primary
                                disabled={
                                  busy ||
                                  selected.date > data.today ||
                                  selected.items.some(
                                    (item) => item.required && !item.checkedAt,
                                  )
                                }
                                onClick={() => setConfirmation("confirm")}
                              >
                                {t("퇴직 확정")}
                              </ActionButton>
                              <ActionButton
                                disabled={busy}
                                onClick={() => setConfirmation("cancel")}
                              >
                                {t("처리 건 취소")}
                              </ActionButton>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <p className="workEmpty">
                  {t("등록된 퇴직 처리 건이 없습니다.")}
                </p>
              )}
            </GridPanel>
          </div>
        )}
      </section>
      {guard.dialog}
    </WorkspaceShell>
  );
}
