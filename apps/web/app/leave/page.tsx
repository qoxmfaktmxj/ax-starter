"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  LeaveCommand,
  LeaveOverview,
  LeavePolicy,
} from "@/packages/contracts/leave";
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
import "./leave.css";

type View = "self" | "manage";
type Criteria = {
  year?: number;
  view: View;
  employee?: string;
  employeeId?: string;
};
type WithoutRequest<T> = T extends LeaveCommand ? Omit<T, "requestId"> : never;
type Command = WithoutRequest<LeaveCommand>;
const statusLabels = {
  PENDING: "승인 대기",
  APPROVED: "승인",
  REJECTED: "반려",
  CANCELLED: "취소",
};
const initialCriteria: Criteria = { view: "self" };

async function overview(
  criteria: Criteria,
  signal?: AbortSignal,
): Promise<LeaveOverview> {
  const params = new URLSearchParams({ view: criteria.view });
  if (criteria.year) params.set("year", String(criteria.year));
  if (criteria.employee) params.set("employee", criteria.employee);
  if (criteria.employeeId) params.set("employeeId", criteria.employeeId);
  const result = await fetch("/api/leave?" + params, {
    cache: "no-store",
    signal,
  });
  if (!result.ok)
    throw new Error(
      (await result.json()).message ?? "휴가를 조회하지 못했습니다.",
    );
  return result.json();
}

// 익일 퇴근 근무에서 자정 이후 시각을 고를 때 쓴다. 서버가 근무표로 다시 판정한다.
function DayOffsetSelect({
  label,
  name,
  disabled,
}: {
  label: string;
  name: string;
  disabled: boolean;
}) {
  const { t } = useLanguage();
  return (
    <label className="workField">
      {t(label)}
      <select name={name} defaultValue="0" disabled={disabled}>
        <option value="0">{t("근무일 당일")}</option>
        <option value="1">{t("익일")}</option>
      </select>
    </label>
  );
}

function PolicySelect({ policies }: { policies: LeavePolicy[] }) {
  const { t } = useLanguage();
  return (
    <label className="workField">
      {t("휴가 기준")}
      <select name="policyId" required defaultValue="">
        <option value="">{t("선택하세요")}</option>
        {policies.map((policy) => (
          <option key={policy.id} value={policy.id}>
            {policy.name} ({policy.unit}
            {t("분")})
          </option>
        ))}
      </select>
    </label>
  );
}

export default function LeavePage() {
  const { t } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  const [criteria, setCriteria] = useState(initialCriteria);
  const [data, setData] = useState<LeaveOverview>();
  const [year, setYear] = useState("");
  const [search, setSearch] = useState("");
  const [carryPolicyId, setCarryPolicyId] = useState("");
  const [pending, setPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const lastRequest = useRef<{ payload: string; id: string } | null>(null);
  const focus = useRef<HTMLDivElement>(null);
  const guard = useDiscardGuard(
    dirty,
    pending || saving,
    focus,
    () => void leaveWorkspace("/login"),
  );
  const authorized = me?.permissions.some(
    (permission) =>
      permission === "leave.self" || permission === "leave.manage",
  );
  const busy = pending || saving || guard.leaving;

  useEffect(() => {
    if (!authorized) return;
    const controller = new AbortController();
    overview(initialCriteria, controller.signal)
      .then((result) => {
        setData(result);
        setYear(String(result.year));
        if (!result.canRequest && result.canManage)
          setCriteria({ view: "manage", year: result.year });
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(failure.message);
      });
    return () => controller.abort();
  }, [authorized]);

  async function load(next: Criteria) {
    setPending(true);
    setError("");
    try {
      const result = await overview(next);
      setCriteria({
        ...next,
        year: result.year,
        view: !result.canRequest && result.canManage ? "manage" : next.view,
      });
      setData(result);
      setYear(String(result.year));
      return true;
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "휴가를 조회하지 못했습니다.",
      );
      return false;
    } finally {
      setPending(false);
    }
  }

  function browse(next: Criteria) {
    guard.request(async () => {
      setNotice("");
      if (await load(next)) {
        setDirty(false);
        setFormRevision((revision) => revision + 1);
      }
    });
  }
  const [formRevision, setFormRevision] = useState(0);

  async function change(command: Command, form?: HTMLFormElement) {
    if (busy) return;
    setSaving(true);
    setError("");
    setNotice("");
    const payload = JSON.stringify(command);
    if (lastRequest.current?.payload !== payload)
      lastRequest.current = { payload, id: clientUuid() };
    try {
      const result = await fetch("/api/leave", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...command, requestId: lastRequest.current.id }),
      });
      if (!result.ok)
        throw new Error(
          (await result.json()).message ?? "휴가를 처리하지 못했습니다.",
        );
      lastRequest.current = null;
      if (form) {
        form.reset();
        setDirty(false);
      }
      setNotice(
        command.action === "carry"
          ? "휴가를 이월했습니다."
          : "휴가 정보를 저장했습니다.",
      );
      await load(criteria);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "휴가를 처리하지 못했습니다.",
      );
    } finally {
      setSaving(false);
    }
  }

  function submit(
    event: FormEvent<HTMLFormElement>,
    action: "createPolicy" | "grant" | "request" | "carry",
  ) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const field = (key: string) => String(fields.get(key) ?? "");
    const policyId = field("policyId");
    if (action === "carry") {
      const option = data?.carryOptions.find(
        (entry) => entry.targetPolicy.id === policyId,
      );
      if (!option || !criteria.employeeId) return;
      void change(
        {
          action,
          employeeId: criteria.employeeId,
          sourcePolicyId: option.sourcePolicy.id,
          targetPolicyId: policyId,
          minutes: Number(field("minutes")),
          limitMinutes: Number(field("limitMinutes")),
          validThrough: field("validThrough"),
        },
        event.currentTarget,
      );
      return;
    }
    const command =
      action === "createPolicy"
        ? ({
            action,
            year: data!.year,
            code: field("code"),
            name: field("name"),
            unit: Number(field("unit")),
          } as const)
        : action === "grant"
          ? ({
              action,
              employeeId: criteria.employeeId!,
              policyId,
              minutes: Number(field("minutes")),
            } as const)
          : ({
              action,
              policyId,
              date: field("date"),
              start: field("start"),
              end: field("end"),
              ...(field("startDayOffset") === "1"
                ? { startDayOffset: 1 as const }
                : {}),
              ...(field("endDayOffset") === "1"
                ? { endDayOffset: 1 as const }
                : {}),
              reason: field("reason"),
            } as const);
    void change(command, event.currentTarget);
  }

  if (!me)
    return (
      <p role={authError ? "alert" : "status"}>
        {t(authError || "업무 계정을 확인하고 있습니다.")}
      </p>
    );
  const manage = criteria.view === "manage";
  const carryOptions =
    data?.carryOptions.filter(
      (option) =>
        option.source.regularAvailable > 0 && !option.source.carriedOut,
    ) ?? [];
  const carryOption = carryOptions.find(
    (option) => option.targetPolicy.id === carryPolicyId,
  );
  const policyLabel = (id: string) =>
    data?.policies.find((policy) => policy.id === id)?.name ?? "";
  return (
    <WorkspaceShell
      scopeLabel={scopeLabel(me.dataScope)}
      onHome={() => guard.navigate("/")}
      onSignOut={guard.signOut}
      onNavigate={(href) => {
        if (href !== "/leave") guard.navigate(href);
      }}
      menu={groupwareMenu(availableShortcuts(me.permissions, me), "/leave")}
    >
      <section className="workspaceMain leaveWorkspace">
        <header className="workspaceHeader">
          <h1>{t("휴가 관리")}</h1>
        </header>
        {!authorized && (
          <p role="alert">
            {t("휴가를 처리할 권한 또는 사원 연결을 확인하세요.")}
          </p>
        )}
        {(error || guard.error) && (
          <p role="alert">{t(error || guard.error)}</p>
        )}
        {notice && <p role="status">{t(notice)}</p>}
        {authorized && !data && !error && <p role="status">{t("조회 중")}</p>}
        {authorized && error && (
          <ActionButton disabled={busy} onClick={() => browse(criteria)}>
            {t("다시 조회")}
          </ActionButton>
        )}
        {data && (
          <>
            <div
              className="workspaceActions leaveActions"
              ref={focus}
              tabIndex={-1}
              role="group"
              aria-label={t("휴가 관리")}
            >
              {data.canRequest && (
                <ActionButton
                  aria-pressed={!manage}
                  disabled={busy}
                  onClick={() => browse({ view: "self", year: data.year })}
                >
                  {t("내 휴가")}
                </ActionButton>
              )}
              {data.canManage && (
                <ActionButton
                  aria-pressed={manage}
                  disabled={busy}
                  onClick={() => browse({ view: "manage", year: data.year })}
                >
                  {t("휴가 승인/부여")}
                </ActionButton>
              )}
            </div>
            <SearchPanel
              pending={pending}
              disabled={busy}
              onSubmit={(event) => {
                event.preventDefault();
                browse({
                  ...criteria,
                  year: Number(year),
                  employee: manage ? search : "",
                  employeeId: undefined,
                });
              }}
            >
              <TextField
                label="연도"
                type="number"
                min={2000}
                max={2100}
                required
                value={year}
                onChange={(event) => setYear(event.target.value)}
              />
              {manage && (
                <TextField
                  label="사번/성명"
                  value={search}
                  maxLength={80}
                  onChange={(event) => setSearch(event.target.value)}
                />
              )}
            </SearchPanel>

            <div
              key={formRevision}
              className="leaveForms"
              onChange={() => setDirty(true)}
            >
              {manage && data.canCreatePolicy && (
                <GridPanel title="휴가 기준 등록">
                  <form
                    className="workspaceFilters"
                    onSubmit={(event) => submit(event, "createPolicy")}
                  >
                    <TextField
                      label="코드"
                      name="code"
                      required
                      maxLength={20}
                      pattern={"[A-Za-z0-9_\\-]+"}
                      disabled={busy}
                    />
                    <TextField
                      label="명칭"
                      name="name"
                      required
                      maxLength={50}
                      disabled={busy}
                    />
                    <TextField
                      label="사용 단위 (분)"
                      name="unit"
                      type="number"
                      min={1}
                      max={720}
                      required
                      disabled={busy}
                    />
                    <ActionButton type="submit" primary disabled={busy}>
                      {t("기준 등록")}
                    </ActionButton>
                  </form>
                </GridPanel>
              )}
              {manage && criteria.employee && (
                <GridPanel title="휴가 부여">
                  <div className="workspaceFilters">
                    <label>
                      {t("대상 사원")}
                      <select
                        value={criteria.employeeId ?? ""}
                        disabled={busy}
                        onChange={(event) => {
                          event.stopPropagation();
                          browse({
                            ...criteria,
                            employeeId: event.target.value || undefined,
                          });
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
                          <option value={employee.id} key={employee.id}>
                            {employee.name} ({employee.employeeNo})
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {criteria.employeeId && (
                    <form
                      className="workspaceFilters"
                      onSubmit={(event) => submit(event, "grant")}
                    >
                      <PolicySelect policies={data.policies} />
                      <TextField
                        label="부여 시간 (분)"
                        name="minutes"
                        type="number"
                        min={1}
                        max={525600}
                        required
                        disabled={busy}
                      />
                      <ActionButton
                        type="submit"
                        primary
                        disabled={busy || !data.policies.length}
                      >
                        {t("휴가 부여")}
                      </ActionButton>
                    </form>
                  )}
                </GridPanel>
              )}
              {manage &&
                data.canCreatePolicy &&
                criteria.employeeId &&
                data.year === Number(data.today.slice(0, 4)) && (
                  <GridPanel title="전년도 휴가 이월">
                    {!carryOptions.length ? (
                      <p className="workEmpty">
                        {t("이월할 수 있는 전년도 휴가가 없습니다.")}
                      </p>
                    ) : (
                      <form
                        className="workspaceFilters"
                        onSubmit={(event) => submit(event, "carry")}
                      >
                        <label>
                          {t("이월 대상 기준")}
                          <select
                            name="policyId"
                            required
                            value={carryOption?.targetPolicy.id ?? ""}
                            onChange={(event) =>
                              setCarryPolicyId(event.target.value)
                            }
                            disabled={busy}
                          >
                            <option value="">{t("선택하세요")}</option>
                            {carryOptions.map(
                              ({ sourcePolicy, targetPolicy }) => (
                                <option
                                  key={targetPolicy.id}
                                  value={targetPolicy.id}
                                >
                                  {sourcePolicy.name} ({sourcePolicy.code})
                                </option>
                              ),
                            )}
                          </select>
                        </label>
                        {carryOption && (
                          <p className="leaveCarryPreview">
                            {carryOption.sourcePolicy.year} →{" "}
                            {carryOption.targetPolicy.year} / {t("전년도 가용")}{" "}
                            {carryOption.source.regularAvailable}
                            {t("분")}
                            {" / "}
                            {t("전년도 예약")} {carryOption.source.pending}
                            {t("분")}
                          </p>
                        )}
                        <TextField
                          label="이월 한도 (분)"
                          name="limitMinutes"
                          type="number"
                          min={1}
                          max={525600}
                          required
                          disabled={busy}
                        />
                        <TextField
                          label="이월 시간 (분)"
                          name="minutes"
                          type="number"
                          min={1}
                          max={carryOption?.source.regularAvailable ?? 525600}
                          required
                          disabled={busy}
                        />
                        <TextField
                          label="이월 유효기한"
                          name="validThrough"
                          type="date"
                          min={data.today}
                          max={data.year + "-12-31"}
                          required
                          disabled={busy}
                        />
                        <ActionButton
                          type="submit"
                          primary
                          disabled={busy || !carryOption}
                        >
                          {t("휴가 이월 실행")}
                        </ActionButton>
                      </form>
                    )}
                  </GridPanel>
                )}
              {!manage && data.canRequest && (
                <GridPanel title="휴가 신청">
                  <form
                    className="workspaceFilters"
                    onSubmit={(event) => submit(event, "request")}
                  >
                    <PolicySelect policies={data.policies} />
                    <TextField
                      label="휴가일"
                      name="date"
                      type="date"
                      min={data.year + "-01-01"}
                      max={data.year + "-12-31"}
                      disabled={busy}
                      required
                    />
                    <DayOffsetSelect
                      label="시작 시각 일자"
                      name="startDayOffset"
                      disabled={busy}
                    />
                    <TextField
                      label="시작 시각"
                      name="start"
                      type="time"
                      disabled={busy}
                      required
                    />
                    <DayOffsetSelect
                      label="종료 시각 일자"
                      name="endDayOffset"
                      disabled={busy}
                    />
                    <TextField
                      label="종료 시각"
                      name="end"
                      type="time"
                      disabled={busy}
                      required
                    />
                    <TextField
                      label="신청 사유"
                      name="reason"
                      maxLength={300}
                      disabled={busy}
                      required
                    />
                    <ActionButton
                      type="submit"
                      primary
                      disabled={busy || !data.policies.length}
                    >
                      {t("휴가 신청")}
                    </ActionButton>
                  </form>
                </GridPanel>
              )}
            </div>

            <GridPanel title="휴가 기준과 잔액">
              {!data.policies.length ? (
                <p className="workEmpty">
                  {t("선택한 연도에 등록된 휴가 기준이 없습니다.")}
                </p>
              ) : (
                <div className="leaveTable">
                  <table>
                    <thead>
                      <tr>
                        {[
                          "코드",
                          "휴가 기준",
                          "사용 단위 (분)",
                          ...(data.balances.length
                            ? [
                                "부여 (분)",
                                "예약 (분)",
                                "사용 (분)",
                                "이월 입액 (분)",
                                "이월 차감 (분)",
                                "이월 만료 (분)",
                                "이월 유효기한",
                                "잔여 (분)",
                              ]
                            : []),
                        ].map((label) => (
                          <th key={label} scope="col">
                            {t(label)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.policies.map((item) => {
                        const balance = data.balances.find(
                          (entry) => entry.policyId === item.id,
                        );
                        return (
                          <tr key={item.id}>
                            <td>{item.code}</td>
                            <th scope="row">{item.name}</th>
                            <td>{item.unit}</td>
                            {balance && (
                              <>
                                <td>{balance.granted}</td>
                                <td>{balance.pending}</td>
                                <td>{balance.used}</td>
                                <td>{balance.carriedIn}</td>
                                <td>{balance.carriedOut}</td>
                                <td>{balance.carryExpired}</td>
                                <td>{balance.carryValidThrough ?? "-"}</td>
                                <td>{balance.available}</td>
                              </>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </GridPanel>
            {!!data.carryHistory.length && (
              <GridPanel title="휴가 이월 내역">
                <div className="leaveTable">
                  <table>
                    <thead>
                      <tr>
                        {[
                          "코드",
                          "원본 연도",
                          "귀속 연도",
                          "이월 시간 (분)",
                          "이월 한도 (분)",
                          "이월 유효기한",
                        ].map((heading) => (
                          <th key={heading} scope="col">
                            {t(heading)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.carryHistory.map((entry) => (
                        <tr key={entry.id}>
                          <th scope="row">{entry.code}</th>
                          <td>{entry.sourceYear}</td>
                          <td>{entry.targetYear}</td>
                          <td>{entry.minutes}</td>
                          <td>{entry.limitMinutes}</td>
                          <td>{entry.validThrough}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </GridPanel>
            )}
            <GridPanel title="휴가 신청 내역">
              {!data.entries.length ? (
                <p className="workEmpty">{t("조회된 휴가 신청이 없습니다.")}</p>
              ) : (
                <div className="leaveTable">
                  <table>
                    <thead>
                      <tr>
                        {[
                          ...(manage ? ["사원"] : []),
                          "휴가 기준",
                          "휴가일",
                          "신청 시간",
                          "인정 휴가 (분)",
                          "신청 사유",
                          "상태",
                          "처리",
                        ].map((label) => (
                          <th key={label} scope="col">
                            {t(label)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {data.entries.map((entry) => (
                        <tr key={entry.id}>
                          {manage && <td>{entry.employeeName}</td>}
                          <td>{policyLabel(entry.policyId)}</td>
                          <th scope="row">{entry.date}</th>
                          <td>
                            {entry.startDayOffset ? t("익일") + " " : ""}
                            {entry.start} -{" "}
                            {entry.endDayOffset ? t("익일") + " " : ""}
                            {entry.end}
                          </td>
                          <td>
                            {entry.minutes}
                            {entry.carryMinutes > 0 && (
                              <small className="leaveCarryUsage">
                                {t("이월 사용분")} {entry.carryMinutes}
                                {t("분")}
                              </small>
                            )}
                          </td>
                          <td className="leaveReason">{entry.reason}</td>
                          <td>{t(statusLabels[entry.status])}</td>
                          <td>
                            <div className="leaveActions">
                              {(
                                [
                                  ["approve", "승인", entry.canDecide],
                                  ["reject", "반려", entry.canDecide],
                                  ["cancel", "취소", entry.canCancel],
                                ] as const
                              )
                                .filter(([, , show]) => show)
                                .map(([action, label]) => (
                                  <ActionButton
                                    key={action}
                                    size="compact"
                                    disabled={busy}
                                    aria-label={entry.date + " " + t(label)}
                                    onClick={() =>
                                      guard.request(async () => {
                                        await change({
                                          action,
                                          leaveId: entry.id,
                                          rowVersion: entry.rowVersion,
                                        });
                                        setDirty(false);
                                        setFormRevision(
                                          (revision) => revision + 1,
                                        );
                                      })
                                    }
                                  >
                                    {t(label)}
                                  </ActionButton>
                                ))}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </GridPanel>
          </>
        )}
      </section>
      {guard.dialog}
    </WorkspaceShell>
  );
}
