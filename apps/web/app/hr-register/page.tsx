"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  hrBasisKinds,
  type HrBasisKind,
  type HrRegister,
  type HrRegisterCommand,
} from "@/packages/contracts/hr-register";
import { DataGrid, type GridColumn } from "@/packages/grid/DataGrid";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  SearchPanel,
  TextField,
  WorkspaceShell,
} from "@/packages/ui/workspace/Workspace";
import { clientUuid } from "../clientUuid";
import { availableShortcuts, groupwareMenu } from "../home/navigation";
import { leaveWorkspace } from "../leaveWorkspace";
import { useDiscardGuard } from "../useDiscardGuard";
import { scopeLabel, useWorkspaceUser } from "../useWorkspaceUser";
import "./hr-register.css";

const basisLabels = { GRADE: "직급", POSITION: "직책", REASON: "발령 사유" };
const basisStart = { kind: "GRADE" as HrBasisKind, code: "", name: "" };
const appointmentStart = {
  effectiveDate: "",
  orgId: "",
  gradeId: "",
  positionId: "",
  reasonId: "",
};
const basisColumns: GridColumn[] = [
  { field: "kind", label: "구분", kind: "text", editable: false },
  { field: "code", label: "코드", kind: "text", editable: false },
  { field: "name", label: "명칭", kind: "text", editable: false },
];
const historyColumns: GridColumn[] = [
  { field: "effectiveDate", label: "시행일", kind: "date", editable: false },
  { field: "reason", label: "발령 사유", kind: "text", editable: false },
  { field: "before", label: "변경 전", kind: "text", editable: false },
  { field: "after", label: "변경 후", kind: "text", editable: false },
];

type RegisterQuery = {
  employee: string;
  employeeId: string;
  historyPage: number;
};
type CommandInput =
  | Omit<Extract<HrRegisterCommand, { action: "createBasis" }>, "requestId">
  | Omit<
      Extract<HrRegisterCommand, { action: "applyAppointment" }>,
      "requestId"
    >;

const emptyQuery: RegisterQuery = {
  employee: "",
  employeeId: "",
  historyPage: 1,
};

async function readRegister(query: RegisterQuery, signal?: AbortSignal) {
  const params = new URLSearchParams({
    employee: query.employee,
    historyPage: String(query.historyPage),
  });
  if (query.employeeId) params.set("employeeId", query.employeeId);
  const response = await fetch("/api/hr-register?" + params, {
    signal,
    cache: "no-store",
  });
  if (!response.ok)
    throw new Error(
      (await response.json()).message ?? "인사 정보를 조회하지 못했습니다.",
    );
  return (await response.json()) as HrRegister;
}

export default function HrRegisterPage() {
  const { t } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  const allowed =
    me?.permissions.includes("hr.register.manage") && me.dataScope === "ALL";
  const [section, setSection] = useState<"basis" | "appointments">("basis");
  const [data, setData] = useState<HrRegister | null>(null);
  const [query, setQuery] = useState(emptyQuery);
  const [employeeText, setEmployeeText] = useState("");
  const [basis, setBasis] = useState(basisStart);
  const [appointment, setAppointment] = useState(appointmentStart);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const requestRef = useRef<{ payload: string; id: string } | null>(null);
  const launchRef = useRef<HTMLDivElement>(null);
  const selected = data?.selected;
  const dirty =
    basis.code !== "" ||
    basis.name !== "" ||
    Boolean(
      appointment.gradeId ||
      appointment.positionId ||
      appointment.reasonId ||
      (appointment.effectiveDate &&
        appointment.effectiveDate !== data?.effectiveDate) ||
      (appointment.orgId && appointment.orgId !== selected?.assignment.orgId),
    );
  const guard = useDiscardGuard(
    dirty,
    loading || saving,
    launchRef,
    () => void leaveWorkspace("/login"),
  );
  const revision = useRef(0);
  const loadBasisRows = useCallback(
    async (start: number, end: number) => {
      const rows = data?.basis ?? [];
      return {
        total: rows.length,
        rows: rows
          .slice(start, end)
          .map((item) => ({ ...item, kind: t(basisLabels[item.kind]) })),
      };
    },
    [data, t],
  );
  const loadHistoryRows = useCallback(
    async (start: number, end: number) => {
      const rows = data?.history ?? [];
      const display = (assignment: (typeof rows)[number]["before"]) =>
        [assignment.orgName, assignment.grade, assignment.position]
          .filter(Boolean)
          .join(" / ");
      return {
        total: rows.length,
        rows: rows.slice(start, end).map((entry) => ({
          ...entry,
          before: display(entry.before),
          after: display(entry.after),
        })),
      };
    },
    [data],
  );

  useEffect(() => {
    if (!allowed) return;
    const controller = new AbortController();
    readRegister(emptyQuery, controller.signal)
      .then((result) => {
        revision.current += 1;
        setData(result);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(reason.message);
      });
    return () => controller.abort();
  }, [allowed]);

  async function load(next: RegisterQuery, resetAppointment = true) {
    setLoading(true);
    setError("");
    try {
      const result = await readRegister(next);
      revision.current += 1;
      setData((previous) =>
        resetAppointment
          ? result
          : { ...result, selected: previous?.selected ?? null },
      );
      setQuery(next);
      if (resetAppointment) {
        setAppointment({
          ...appointmentStart,
          effectiveDate: result.effectiveDate,
          orgId: result.selected?.assignment.orgId ?? "",
        });
      }
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : "인사 정보를 조회하지 못했습니다.",
      );
    } finally {
      setLoading(false);
    }
  }

  function selectSection(next: typeof section) {
    if (section === next) return;
    guard.request(() => {
      setBasis(basisStart);
      setAppointment({
        ...appointmentStart,
        effectiveDate: data?.effectiveDate ?? "",
        orgId: selected?.assignment.orgId ?? "",
      });
      setError("");
      setNotice("");
      setSection(next);
    });
  }

  async function save(event: FormEvent, command: CommandInput) {
    event.preventDefault();
    if (saving || loading) return;
    setSaving(true);
    setError("");
    setNotice("");
    const payload = JSON.stringify(command);
    if (requestRef.current?.payload !== payload)
      requestRef.current = { payload, id: clientUuid() };
    try {
      const response = await fetch("/api/hr-register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...command, requestId: requestRef.current.id }),
      });
      if (!response.ok)
        throw new Error(
          (await response.json()).message ?? "인사 정보를 저장하지 못했습니다.",
        );
      requestRef.current = null;
      if (command.action === "createBasis") setBasis(basisStart);
      setNotice(
        command.action === "createBasis"
          ? "인사 기준을 등록했습니다."
          : "발령을 확정했습니다.",
      );
      if (command.action === "applyAppointment") {
        setAppointment(appointmentStart);
        setData(
          (previous) =>
            previous && { ...previous, selected: null, history: [] },
        );
      }
      await load({ ...query, historyPage: 1 });
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : "인사 정보를 저장하지 못했습니다.",
      );
    } finally {
      setSaving(false);
    }
  }

  const busy = loading || saving || guard.leaving;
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
        if (href !== "/hr-register") guard.navigate(href);
      }}
      menu={groupwareMenu(
        availableShortcuts(me.permissions, me),
        "/hr-register",
      )}
    >
      <section className="workspaceMain hrRegister">
        <header className="workspaceHeader">
          <h1>{t("인사 기준관리")}</h1>
        </header>
        {!allowed ? (
          <p role="alert">{t("인사 기준과 발령을 관리할 권한이 없습니다")}</p>
        ) : (
          <>
            <div
              className="hrRegisterActions"
              ref={launchRef}
              tabIndex={-1}
              role="group"
              aria-label={t("인사 기준관리")}
            >
              <ActionButton
                disabled={busy}
                aria-pressed={section === "basis"}
                onClick={() => selectSection("basis")}
              >
                {t("인사 기준")}
              </ActionButton>
              <ActionButton
                disabled={busy}
                aria-pressed={section === "appointments"}
                onClick={() => selectSection("appointments")}
              >
                {t("발령 관리")}
              </ActionButton>
              {error && (
                <ActionButton
                  disabled={busy}
                  onClick={() => guard.request(() => load(query))}
                >
                  {t("다시 조회")}
                </ActionButton>
              )}
            </div>
            {(error || guard.error) && (
              <p role="alert">{t(error || guard.error)}</p>
            )}
            {notice && <p role="status">{t(notice)}</p>}
            {!data && !error && <p role="status">{t("조회 중")}</p>}
            {data && section === "basis" && (
              <>
                <form
                  className="workspaceFilters hrRegisterForm"
                  onSubmit={(event) =>
                    void save(event, { ...basis, action: "createBasis" })
                  }
                >
                  <label className="workField">
                    {t("구분")}
                    <select
                      value={basis.kind}
                      disabled={busy}
                      onChange={(event) =>
                        setBasis({
                          ...basis,
                          kind: event.target.value as HrBasisKind,
                        })
                      }
                    >
                      {hrBasisKinds.map((kind) => (
                        <option key={kind} value={kind}>
                          {t(basisLabels[kind])}
                        </option>
                      ))}
                    </select>
                  </label>
                  <TextField
                    label="코드"
                    required
                    pattern={"[A-Za-z0-9_\\-]+"}
                    maxLength={20}
                    disabled={busy}
                    value={basis.code}
                    onChange={(event) =>
                      setBasis({ ...basis, code: event.target.value })
                    }
                  />
                  <TextField
                    label="명칭"
                    required
                    maxLength={50}
                    disabled={busy}
                    value={basis.name}
                    onChange={(event) =>
                      setBasis({ ...basis, name: event.target.value })
                    }
                  />
                  <ActionButton
                    type="submit"
                    primary
                    disabled={busy}
                    pending={saving}
                    pendingLabel={t("저장 중")}
                  >
                    {t("기준 등록")}
                  </ActionButton>
                </form>
                <GridPanel title="등록된 인사 기준">
                  <DataGrid
                    mode="browse"
                    label={t("등록된 인사 기준")}
                    columns={basisColumns}
                    loadRows={loadBasisRows}
                    refreshRevision={revision.current}
                  />
                </GridPanel>
              </>
            )}
            {data && section === "appointments" && (
              <>
                <SearchPanel
                  pending={loading}
                  disabled={busy}
                  onSubmit={(event) => {
                    event.preventDefault();
                    guard.request(() =>
                      load({
                        employee: employeeText,
                        employeeId: "",
                        historyPage: 1,
                      }),
                    );
                  }}
                >
                  <TextField
                    label="사번/성명"
                    required
                    maxLength={80}
                    value={employeeText}
                    disabled={busy}
                    onChange={(event) => setEmployeeText(event.target.value)}
                  />
                </SearchPanel>
                {query.employee && (
                  <label className="workField">
                    {t("대상 사원")}
                    <select
                      value={query.employeeId}
                      disabled={busy}
                      onChange={(event) => {
                        const employeeId = event.target.value;
                        guard.request(() =>
                          load({ ...query, employeeId, historyPage: 1 }),
                        );
                      }}
                    >
                      <option value="">
                        {t(
                          data.employees.length
                            ? "사원을 선택하세요"
                            : "검색된 사원이 없습니다.",
                        )}
                      </option>
                      {data.employees.map((employee) => (
                        <option key={employee.id} value={employee.id}>
                          {employee.name} ({employee.employeeNo}) /{" "}
                          {employee.assignment.orgName}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {selected && (
                  <>
                    <p>
                      {t("현재 발령 정보")} /{" "}
                      {[
                        selected.assignment.orgName,
                        selected.assignment.grade,
                        selected.assignment.position,
                      ]
                        .filter(Boolean)
                        .join(" / ")}
                    </p>
                    <form
                      className="workspaceFilters hrRegisterForm"
                      onSubmit={(event) =>
                        void save(event, {
                          action: "applyAppointment",
                          employeeId: selected.id,
                          rowVersion: selected.rowVersion,
                          effectiveDate: appointment.effectiveDate,
                          orgId: appointment.orgId,
                          reasonId: appointment.reasonId,
                          gradeId: appointment.gradeId || null,
                          positionId: appointment.positionId || null,
                        })
                      }
                    >
                      <TextField
                        type="date"
                        label="시행일"
                        required
                        max={data.effectiveDate}
                        value={appointment.effectiveDate}
                        disabled={busy}
                        onChange={(event) =>
                          setAppointment({
                            ...appointment,
                            effectiveDate: event.target.value,
                          })
                        }
                      />
                      <label className="workField">
                        {t("발령 조직")}
                        <select
                          required
                          value={appointment.orgId}
                          disabled={busy}
                          onChange={(event) =>
                            setAppointment({
                              ...appointment,
                              orgId: event.target.value,
                            })
                          }
                        >
                          {data.organizations.map((org) => (
                            <option key={org.id} value={org.id}>
                              {org.name} ({org.code})
                            </option>
                          ))}
                        </select>
                      </label>
                      {(
                        [
                          ["GRADE", "gradeId"],
                          ["POSITION", "positionId"],
                          ["REASON", "reasonId"],
                        ] as const
                      ).map(([kind, field]) => (
                        <label className="workField" key={kind}>
                          {t(basisLabels[kind])}
                          <select
                            required={kind === "REASON"}
                            value={appointment[field]}
                            disabled={busy}
                            onChange={(event) =>
                              setAppointment({
                                ...appointment,
                                [field]: event.target.value,
                              })
                            }
                          >
                            <option value="">
                              {t(
                                kind === "REASON"
                                  ? "선택하세요"
                                  : "현재 값 유지",
                              )}
                            </option>
                            {data.basis
                              .filter((item) => item.kind === kind)
                              .map((item) => (
                                <option key={item.id} value={item.id}>
                                  {item.name} ({item.code})
                                </option>
                              ))}
                          </select>
                        </label>
                      ))}
                      <ActionButton
                        type="submit"
                        primary
                        disabled={busy}
                        pending={saving}
                        pendingLabel={t("저장 중")}
                      >
                        {t("발령 확정")}
                      </ActionButton>
                    </form>
                    <GridPanel title="발령 이력">
                      <DataGrid
                        mode="browse"
                        label={t("발령 이력")}
                        columns={historyColumns}
                        loadRows={loadHistoryRows}
                        refreshRevision={revision.current}
                        pageSize={20}
                      />
                      <div className="hrRegisterActions">
                        <ActionButton
                          disabled={busy || query.historyPage === 1}
                          onClick={() =>
                            void load(
                              { ...query, historyPage: query.historyPage - 1 },
                              false,
                            )
                          }
                        >
                          {t("이전")}
                        </ActionButton>
                        <span>{query.historyPage}</span>
                        <ActionButton
                          disabled={busy || !data.hasNextHistoryPage}
                          onClick={() =>
                            void load(
                              { ...query, historyPage: query.historyPage + 1 },
                              false,
                            )
                          }
                        >
                          {t("다음")}
                        </ActionButton>
                      </div>
                    </GridPanel>
                  </>
                )}
              </>
            )}
          </>
        )}
      </section>
      {guard.dialog}
    </WorkspaceShell>
  );
}
