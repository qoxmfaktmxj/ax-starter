"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  disciplineActions,
  educationLevels,
  emergencyRelationships,
  militaryStatuses,
  personnelDetails,
  personnelSources,
  type PersonnelCommand,
  type PersonnelDetails,
  type PersonnelKind,
  type PersonnelOverview,
  type PersonnelRecord,
} from "@/packages/contracts/personnel";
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
import "./personnel.css";

const category: Record<PersonnelKind, string> = {
  CAREER: "경력",
  EDUCATION: "학력",
  CERTIFICATE: "자격",
  REWARD: "포상",
  DISCIPLINE: "징계",
  EMERGENCY_CONTACT: "비상연락처",
  MILITARY: "병역",
};
const labels = {
  DRAFT: "작성 중",
  APPROVED: "승인",
  DISCARDED: "폐기",
  EMPLOYEE_STATEMENT: "사원 제출 자료",
  HR_RECORD: "인사 원본 기록",
  ISSUER_CONFIRMATION: "발급기관 확인",
  SECONDARY: "중등",
  ASSOCIATE: "전문학사",
  BACHELOR: "학사",
  MASTER: "석사",
  DOCTORATE: "박사",
  OTHER: "기타",
  WARNING: "경고",
  REPRIMAND: "견책",
  SUSPENSION: "정직",
  FAMILY: "가족",
  FRIEND: "지인",
  COMPLETED: "복무 완료",
  IN_SERVICE: "복무 중",
  NOT_APPLICABLE: "해당 없음",
} as const;

type SelectField = {
  name: string;
  label: string;
  options: readonly (keyof typeof labels)[];
};
type InputField = {
  name: string;
  label: string;
  input?: "date" | "number" | "tel";
  optional?: boolean;
};
const fields: Record<PersonnelKind, (SelectField | InputField)[]> = {
  CAREER: [
    { name: "employer", label: "근무처" },
    { name: "position", label: "직책" },
    { name: "from", label: "시작일", input: "date" },
    { name: "to", label: "종료일", input: "date", optional: true },
  ],
  EDUCATION: [
    { name: "school", label: "교육기관" },
    { name: "level", label: "학위", options: educationLevels },
    { name: "major", label: "전공", optional: true },
    { name: "year", label: "이수 연도", input: "number" },
  ],
  CERTIFICATE: [
    { name: "title", label: "자격명" },
    { name: "issuer", label: "발급기관" },
    { name: "date", label: "취득일", input: "date" },
  ],
  REWARD: [
    { name: "title", label: "포상명" },
    { name: "issuer", label: "수여기관" },
    { name: "date", label: "포상일", input: "date" },
  ],
  DISCIPLINE: [
    { name: "measure", label: "조치 구분", options: disciplineActions },
    { name: "date", label: "조치일", input: "date" },
  ],
  EMERGENCY_CONTACT: [
    { name: "relationship", label: "관계", options: emergencyRelationships },
    { name: "phone", label: "전화번호", input: "tel" },
  ],
  MILITARY: [{ name: "status", label: "복무 상태", options: militaryStatuses }],
};

type Criteria = {
  view: "self" | "manage";
  kind: PersonnelKind;
  employee: string;
  employeeId: string;
  page: number;
};
type WithoutRequest<T> = T extends PersonnelCommand
  ? Omit<T, "requestId">
  : never;
type Command = WithoutRequest<PersonnelCommand>;
const initialCriteria: Criteria = {
  view: "self",
  kind: "CAREER",
  employee: "",
  employeeId: "",
  page: 1,
};

async function overview(
  query: Criteria,
  signal?: AbortSignal,
): Promise<PersonnelOverview> {
  const params = new URLSearchParams({
    view: query.view,
    kind: query.kind,
    employee: query.employee,
    page: String(query.page),
  });
  if (query.employeeId) params.set("employeeId", query.employeeId);
  const response = await fetch("/api/personnel?" + params, {
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw new Error(
      (await response.json()).message ?? "인사기록을 조회하지 못했습니다.",
    );
  return response.json();
}

function fieldValue(details: PersonnelDetails, name: string) {
  return String(
    (details as unknown as Record<string, string | number | null>)[name] ?? "",
  );
}

export default function PersonnelPage() {
  const { t } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  const allowed = me?.permissions.some(
    (permission) =>
      permission === "personnel.self" || permission === "personnel.manage",
  );
  const [query, setQuery] = useState(initialCriteria);
  const [data, setData] = useState<PersonnelOverview>();
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [draft, setDraft] = useState<PersonnelRecord | null>(null);
  const [dirty, setDirty] = useState(false);
  const focus = useRef<HTMLDivElement>(null);
  const request = useRef<{ payload: string; id: string } | null>(null);
  const guard = useDiscardGuard(
    dirty,
    saving || loading,
    focus,
    () => void leaveWorkspace("/login"),
  );
  const busy = loading || saving || guard.leaving;

  useEffect(() => {
    if (!allowed) return;
    const controller = new AbortController();
    overview(initialCriteria, controller.signal)
      .then((result) => {
        setData(result);
        setQuery({ ...initialCriteria, view: result.view });
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(failure.message);
      });
    return () => controller.abort();
  }, [allowed]);

  async function load(next: Criteria) {
    setLoading(true);
    setError("");
    try {
      const result = await overview(next);
      setData(result);
      setQuery({ ...next, view: result.view });
      return true;
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "인사기록을 조회하지 못했습니다.",
      );
      return false;
    } finally {
      setLoading(false);
    }
  }

  function select(next: Criteria) {
    guard.request(async () => {
      setNotice("");
      if (await load(next)) {
        setDraft(null);
        setDirty(false);
      }
    });
  }

  async function save(command: Command, form?: HTMLFormElement) {
    if (busy) return;
    setSaving(true);
    setError("");
    setNotice("");
    const payload = JSON.stringify(command);
    if (request.current?.payload !== payload)
      request.current = { payload, id: clientUuid() };
    try {
      const response = await fetch("/api/personnel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...command, requestId: request.current.id }),
      });
      if (!response.ok)
        throw new Error(
          (await response.json()).message ?? "인사기록을 저장하지 못했습니다.",
        );
      request.current = null;
      form?.reset();
      setDirty(false);
      setDraft(null);
      setNotice(
        command.action === "approve"
          ? "인사기록을 승인했습니다."
          : "인사기록을 저장했습니다.",
      );
      await load(command.action === "create" ? { ...query, page: 1 } : query);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "인사기록을 저장하지 못했습니다.",
      );
    } finally {
      setSaving(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data?.selected) return;
    const values = new FormData(event.currentTarget);
    const field = (name: string) => String(values.get(name) ?? "");
    const input = fields[query.kind].map((column) => {
      const value = field(column.name);
      return [
        column.name,
        "input" in column && column.input === "number"
          ? Number(value)
          : "optional" in column && column.optional && !value
            ? null
            : value,
      ];
    });
    const parsed = personnelDetails.safeParse({
      kind: query.kind,
      ...Object.fromEntries(input),
    });
    if (!parsed.success) {
      setError("항목의 입력값과 기간을 확인하세요.");
      return;
    }
    const source = field("source") as (typeof personnelSources)[number];
    void save(
      draft
        ? {
            action: "update",
            recordId: draft.id,
            rowVersion: draft.rowVersion,
            details: parsed.data,
            source,
          }
        : {
            action: "create",
            employeeId: data.selected.id,
            details: parsed.data,
            source,
          },
      event.currentTarget,
    );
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
        if (href !== "/personnel") guard.navigate(href);
      }}
      menu={groupwareMenu(availableShortcuts(me.permissions, me), "/personnel")}
    >
      <section className="workspaceMain personnelWorkspace">
        <header className="workspaceHeader">
          <h1>{t("인사기록카드")}</h1>
        </header>
        {!allowed && (
          <p role="alert">
            {t("인사기록카드 열람 또는 처리 권한을 확인하세요.")}
          </p>
        )}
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
          <>
            <div
              className="workspaceActions personnelActions"
              role="group"
              aria-label={t("인사기록카드")}
              ref={focus}
              tabIndex={-1}
            >
              {data.canSelf && (
                <ActionButton
                  aria-pressed={data.view === "self"}
                  disabled={busy}
                  onClick={() => select(initialCriteria)}
                >
                  {t("내 인사기록")}
                </ActionButton>
              )}
              {data.canManage && (
                <ActionButton
                  aria-pressed={data.view === "manage"}
                  disabled={busy}
                  onClick={() => select({ ...initialCriteria, view: "manage" })}
                >
                  {t("인사기록 관리")}
                </ActionButton>
              )}
            </div>
            {data.view === "manage" && (
              <>
                <SearchPanel
                  pending={loading}
                  disabled={busy}
                  onSubmit={(event) => {
                    event.preventDefault();
                    select({
                      ...query,
                      employee: search,
                      employeeId: "",
                      page: 1,
                    });
                  }}
                >
                  <TextField
                    label="사번/성명"
                    value={search}
                    maxLength={80}
                    required
                    onChange={(event) => setSearch(event.target.value)}
                  />
                </SearchPanel>
                {query.employee && (
                  <div className="workspaceFilters">
                    <label>
                      {t("대상 사원")}
                      <select
                        disabled={busy}
                        value={query.employeeId}
                        onChange={(event) =>
                          select({
                            ...query,
                            employeeId: event.target.value,
                            page: 1,
                          })
                        }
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
                            {employee.orgName}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}
              </>
            )}
            {data.selected && (
              <>
                <p>
                  {data.selected.name} ({data.selected.employeeNo}) /{" "}
                  {data.selected.orgName}
                </p>
                <div
                  className="workspaceActions personnelActions"
                  role="group"
                  aria-label={t("인사기록 분류")}
                >
                  {data.allowedKinds.map((kind) => (
                    <ActionButton
                      key={kind}
                      disabled={busy}
                      aria-pressed={query.kind === kind}
                      onClick={() => select({ ...query, kind, page: 1 })}
                    >
                      {t(category[kind])}
                    </ActionButton>
                  ))}
                </div>
                {data.canChange && (
                  <GridPanel
                    title={draft ? "인사기록 수정" : "인사기록 초안 등록"}
                  >
                    <form
                      key={query.kind + (draft?.id ?? "")}
                      className="workspaceFilters"
                      onChange={() => setDirty(true)}
                      onSubmit={submit}
                    >
                      {fields[query.kind].map((column) => {
                        const value = draft
                          ? fieldValue(draft.details, column.name)
                          : "";
                        return "options" in column ? (
                          <label key={column.name}>
                            {t(column.label)}
                            <select
                              name={column.name}
                              required
                              defaultValue={value}
                              disabled={busy}
                            >
                              <option value="">{t("선택하세요")}</option>
                              {column.options.map((option) => (
                                <option key={option} value={option}>
                                  {t(labels[option])}
                                </option>
                              ))}
                            </select>
                          </label>
                        ) : (
                          <TextField
                            key={column.name}
                            name={column.name}
                            label={column.label}
                            type={column.input ?? "text"}
                            defaultValue={value}
                            required={!column.optional}
                            disabled={busy}
                            maxLength={column.name === "phone" ? 20 : 100}
                            min={column.input === "number" ? 1900 : undefined}
                            max={column.input === "number" ? 2100 : undefined}
                          />
                        );
                      })}
                      <label>
                        {t("정보 원천")}
                        <select
                          name="source"
                          required
                          defaultValue={draft?.source ?? ""}
                          disabled={busy}
                        >
                          <option value="">{t("선택하세요")}</option>
                          {personnelSources.map((source) => (
                            <option key={source} value={source}>
                              {t(labels[source])}
                            </option>
                          ))}
                        </select>
                      </label>
                      {draft && (
                        <ActionButton
                          disabled={busy}
                          onClick={() =>
                            guard.request(() => {
                              setDraft(null);
                              setDirty(false);
                            })
                          }
                        >
                          {t("편집 취소")}
                        </ActionButton>
                      )}
                      <ActionButton
                        type="submit"
                        primary
                        pending={saving}
                        pendingLabel={t("저장 중")}
                        disabled={busy}
                      >
                        {t("초안 저장")}
                      </ActionButton>
                    </form>
                  </GridPanel>
                )}
                <GridPanel title={category[query.kind]}>
                  {data.records.length ? (
                    <ul className="personnelRecords">
                      {data.records.map((record) => (
                        <li key={record.id}>
                          <dl>
                            {fields[record.kind].map((column) => {
                              const value = fieldValue(
                                record.details,
                                column.name,
                              );
                              return (
                                <div key={column.name}>
                                  <dt>{t(column.label)}</dt>
                                  <dd>
                                    {("options" in column && value in labels
                                      ? t(labels[value as keyof typeof labels])
                                      : value) || "-"}
                                  </dd>
                                </div>
                              );
                            })}
                            <div>
                              <dt>{t("정보 원천")}</dt>
                              <dd>{t(labels[record.source])}</dd>
                            </div>
                            {data.view === "manage" && (
                              <div>
                                <dt>{t("상태")}</dt>
                                <dd>{t(labels[record.status])}</dd>
                              </div>
                            )}
                            {record.approvedAt && (
                              <div>
                                <dt>{t("승인일")}</dt>
                                <dd>
                                  {new Intl.DateTimeFormat("sv-SE", {
                                    timeZone: "Asia/Seoul",
                                  }).format(new Date(record.approvedAt))}
                                </dd>
                              </div>
                            )}
                          </dl>
                          {data.canChange && record.status === "DRAFT" && (
                            <div className="workspaceActions personnelActions">
                              <ActionButton
                                disabled={busy}
                                onClick={() =>
                                  guard.request(() => {
                                    setDraft(record);
                                    setDirty(false);
                                  })
                                }
                              >
                                {t("수정")}
                              </ActionButton>
                              <ActionButton
                                disabled={busy}
                                onClick={() =>
                                  guard.request(() =>
                                    save({
                                      action: "approve",
                                      recordId: record.id,
                                      rowVersion: record.rowVersion,
                                    }),
                                  )
                                }
                              >
                                {t("승인")}
                              </ActionButton>
                              <ActionButton
                                disabled={busy}
                                onClick={() =>
                                  guard.request(() =>
                                    save({
                                      action: "discard",
                                      recordId: record.id,
                                      rowVersion: record.rowVersion,
                                    }),
                                  )
                                }
                              >
                                {t("초안 폐기")}
                              </ActionButton>
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="workEmpty">
                      {t("조회된 인사기록이 없습니다.")}
                    </p>
                  )}
                  {(query.page > 1 || data.hasNextPage) && (
                    <div className="workspaceActions personnelActions">
                      <ActionButton
                        disabled={busy || query.page === 1}
                        onClick={() =>
                          select({ ...query, page: query.page - 1 })
                        }
                      >
                        {t("이전")}
                      </ActionButton>
                      <span>{query.page}</span>
                      <ActionButton
                        disabled={busy || !data.hasNextPage}
                        onClick={() =>
                          select({ ...query, page: query.page + 1 })
                        }
                      >
                        {t("다음")}
                      </ActionButton>
                    </div>
                  )}
                </GridPanel>
              </>
            )}
          </>
        )}
      </section>
      {guard.dialog}
    </WorkspaceShell>
  );
}
