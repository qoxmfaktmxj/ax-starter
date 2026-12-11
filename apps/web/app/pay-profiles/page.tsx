"use client";

import { useEffect, useState, type FormEvent } from "react";
import type { PayrollProfileOverview } from "@/packages/contracts/payroll-profiles";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import { SelectField, column, Table } from "../manufacturing/Fields";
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
import { useWorkspaceUser } from "../useWorkspaceUser";
import { PaySchedulePanel } from "./PaySchedulePanel";
import { TaxProfilePanel } from "./TaxProfilePanel";
import "../manufacturing/manufacturing.css";
import "./pay-profiles.css";

const endpoint = "/api/payroll-profiles";
const salary = (value: string) => formatDecimal(value.replace(/\.00$/, ""));
const employeeLabel = (record: {
  employeeNo: string;
  name: string;
  orgName: string;
}) => record.employeeNo + " / " + record.name + " / " + record.orgName;

function EditProfile({
  data,
  saved,
}: {
  data: PayrollProfileOverview;
  saved: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [draft, setDraft] = useState("");
  usePurchaseDraft({
    dirty: Boolean(draft),
    busy: mutation.busy,
    recovery: draft,
  });
  function schedule(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    void mutation.run(async () => {
      await mutation.send(endpoint, {
        action: "schedule",
        employeeId: data.selected?.id,
        ...fields,
      });
      setDraft("");
      saved();
    });
  }
  return (
    <section className="inboxPanel" aria-label={t("급여 기준 등록")}>
      <h2>{t("급여 기준 등록")}</h2>
      <form
        className="payProfileForm"
        onSubmit={schedule}
        onChange={(event) =>
          setDraft(
            Array.from(new FormData(event.currentTarget).values())
              .filter(Boolean)
              .join(" / "),
          )
        }
      >
        <fieldset disabled={mutation.busy}>
          <div className="payProfileFields">
            <TextField
              label="기본급 효력일"
              name="effectiveFrom"
              type="date"
              required
            />
            <TextField
              label="월 기본급(원)"
              name="monthlySalary"
              inputMode="numeric"
              pattern="[1-9][0-9]{0,13}(\.00?)?"
              maxLength={17}
              hint="원 단위로 입력하세요. 예: 3000000"
              required
            />
            <TextField
              label="변경 근거"
              name="evidenceRef"
              maxLength={160}
              required
            />
            <TextField
              label="변경 사유"
              name="reason"
              maxLength={300}
              required
            />
          </div>
        </fieldset>
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        <div>
          <ActionButton type="submit" primary pending={mutation.busy}>
            {t("급여 기준 저장")}
          </ActionButton>
        </div>
      </form>
    </section>
  );
}

function CancelReservation({
  history,
  cancelled,
}: {
  history: PayrollProfileOverview["history"];
  cancelled: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [profileId, setProfileId] = useState("");
  const [draft, setDraft] = useState("");
  usePurchaseDraft({
    dirty: Boolean(draft) || Boolean(profileId),
    busy: mutation.busy,
    recovery: draft,
  });
  function cancel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const row = history.find((item) => item.id === profileId);
    if (!row) return;
    const reason = new FormData(event.currentTarget).get("reason");
    void mutation.run(async () => {
      await mutation.send(endpoint, {
        action: "cancel",
        profileId: row.id,
        rowVersion: row.rowVersion,
        reason,
      });
      setDraft("");
      setProfileId("");
      cancelled();
    });
  }
  return (
    <section className="inboxPanel" aria-label={t("급여 기준 예약 취소")}>
      <h2>{t("급여 기준 예약 취소")}</h2>
      <form className="payProfileForm" onSubmit={cancel}>
        <fieldset disabled={mutation.busy} className="payProfileFields">
          <SelectField
            label="취소할 급여 예약"
            value={profileId}
            onChange={setProfileId}
            options={history.map((profile) => ({
              id: profile.id,
              label:
                profile.effectiveFrom +
                " / " +
                salary(profile.monthlySalary) +
                " KRW",
            }))}
          />
          <TextField
            label="예약 취소 사유"
            name="reason"
            maxLength={300}
            value={draft}
            required
            onChange={(event) => setDraft(event.target.value)}
          />
        </fieldset>
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        <div>
          <ActionButton type="submit" pending={mutation.busy}>
            {t("급여 예약 취소")}
          </ActionButton>
        </div>
      </form>
    </section>
  );
}

function Profiles({ canWrite }: { canWrite: boolean }) {
  const { t, dateFormat } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const navigate = usePurchaseNavigation();
  const [search, setSearch] = useState("");
  const [keyword, setKeyword] = useState("");
  const [date, setDate] = useState("");
  const [asOf, setAsOf] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [notice, setNotice] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => {
    const initial = new URLSearchParams(window.location.search).get(
      "employeeId",
    );
    if (
      initial &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(initial)
    )
      setEmployeeId(initial);
  }, []);
  const query = new URLSearchParams({ employee: keyword, page: String(page) });
  if (employeeId) query.set("employeeId", employeeId);
  if (asOf) query.set("asOf", asOf);
  const request = useRemote<PayrollProfileOverview>(
    endpoint + "?" + query,
    unauthorized,
  );
  const data = request.data;
  function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = search.trim();
    navigate(() => {
      setNotice("");
      if (next === keyword && date === asOf && page === 1) request.reload();
      setPage(1);
      setKeyword(next);
      setAsOf(date);
    });
  }
  function saved(message: string) {
    setNotice(message);
    request.reload();
  }
  const active = data?.activeProfile;
  const writeAllowed = canWrite && data?.canWrite;
  const reservations = writeAllowed
    ? (data?.history.filter((row) => row.canCancel) ?? [])
    : [];
  const employees = data?.employees ?? [];
  const options = employees.map((employee) => ({
    id: employee.id,
    label: employeeLabel(employee),
  }));
  if (data?.selected && !options.some((row) => row.id === data.selected?.id))
    options.push({ id: data.selected.id, label: employeeLabel(data.selected) });
  return (
    <>
      <section className="inboxPanel" aria-label={t("사원 급여 기준 조회")}>
        <form className="inboxActions" onSubmit={lookup}>
          <TextField
            label="사번 또는 이름"
            name="employee"
            maxLength={80}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <TextField
            label="기준일"
            name="asOf"
            type="date"
            value={date || data?.asOf || ""}
            onChange={(event) => setDate(event.target.value)}
          />
          <ActionButton type="submit" primary>
            {t("급여 기준 조회")}
          </ActionButton>
        </form>
        {!data && <FetchState {...request} />}
        {!data && employeeId && request.error && (
          <div>
            <ActionButton
              onClick={() =>
                navigate(() => {
                  setEmployeeId("");
                  setPage(1);
                })
              }
            >
              {t("대상 사원 다시 선택")}
            </ActionButton>
          </div>
        )}
        {keyword && data && !employees.length && (
          <p role="status">{t("검색 조건에 맞는 사원이 없습니다.")}</p>
        )}
        {options.length > 0 && (
          <SelectField
            label="대상 사원"
            value={employeeId}
            options={options}
            onChange={(id) =>
              navigate(() => {
                setEmployeeId(id);
                setNotice("");
                setPage(1);
              })
            }
          />
        )}
      </section>
      {notice && <p role="status">{t(notice)}</p>}
      {data?.selected && (
        <>
          <section className="inboxPanel" aria-label={t("기준일 적용 급여")}>
            <h2>{t("기준일 적용 급여")}</h2>
            <p>
              {employeeLabel(data.selected)} / {data.asOf}
            </p>
            {active ? (
              <dl className="payProfileFields">
                <div>
                  <dt>{t("월 기본급(원)")}</dt>
                  <dd>{salary(active.monthlySalary)}</dd>
                </div>
                <div>
                  <dt>{t("기본급 효력일")}</dt>
                  <dd>{active.effectiveFrom}</dd>
                </div>
                <div>
                  <dt>{t("변경 근거")}</dt>
                  <dd>{active.evidenceRef || "-"}</dd>
                </div>
                <div>
                  <dt>{t("변경 사유")}</dt>
                  <dd>{active.reason || "-"}</dd>
                </div>
              </dl>
            ) : (
              <p role="status">
                {t("기준일에 적용되는 급여 기준이 없습니다.")}
              </p>
            )}
          </section>
          <Table
            title="급여 기준 이력"
            columns={[
              { ...column("date", "기본급 효력일"), kind: "date" },
              column("amount", "월 기본급(원)"),
              column("displayStatus", "상태"),
              column("basis", "변경 근거"),
              column("reason", "변경 사유"),
              column("created", "등록 시각"),
              column("cancelled", "취소 시각"),
              column("cancellationReason", "예약 취소 사유"),
            ]}
            rows={data.history.map((row) => ({
              ...row,
              date: row.effectiveFrom,
              amount: salary(row.monthlySalary),
              displayStatus: t(
                row.status === "CANCELLED"
                  ? "취소"
                  : row.effectiveFrom > data.today
                    ? "예약"
                    : "효력 발생",
              ),
              basis:
                row.source === "BASELINE"
                  ? t("기존 기본급 이관")
                  : row.evidenceRef || "-",
              created: dateFormat.format(new Date(row.createdAt)),
              cancelled: row.cancelledAt
                ? dateFormat.format(new Date(row.cancelledAt))
                : "-",
            }))}
          />
          {(page > 1 || data.hasNextPage) && (
            <nav
              className="inboxActions"
              aria-label={t("급여 기준 이력 페이지")}
            >
              <ActionButton
                disabled={page <= 1}
                onClick={() => navigate(() => setPage(page - 1))}
              >
                {t("이전")}
              </ActionButton>
              <span>{page}</span>
              <ActionButton
                disabled={!data.hasNextPage}
                onClick={() => navigate(() => setPage(page + 1))}
              >
                {t("다음")}
              </ActionButton>
            </nav>
          )}
          {writeAllowed && (
            <EditProfile
              key={"edit/" + employeeId}
              data={data}
              saved={() => saved("급여 기준을 저장했습니다.")}
            />
          )}
          {reservations.length > 0 && (
            <CancelReservation
              key={"cancel/" + employeeId}
              history={reservations}
              cancelled={() => saved("급여 기준 예약을 취소했습니다.")}
            />
          )}
          <TaxProfilePanel
            key={"tax-profile/" + data.selected.id}
            employeeId={data.selected.id}
            asOf={data.asOf}
            canWrite={Boolean(writeAllowed)}
          />
        </>
      )}
    </>
  );
}

function Desk() {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const { me, authError } = useWorkspaceUser();
  const [tab, setTab] = useState<"profiles" | "schedule">("profiles");
  if (!me)
    return (
      <p role={authError ? "alert" : "status"}>
        {t(authError || "권한을 확인하고 있습니다.")}
      </p>
    );
  if (!me.fields.salary?.read)
    return <p role="alert">{t("급여 기준 조회 권한이 필요합니다.")}</p>;
  return (
    <>
      <nav className="inboxActions" aria-label={t("급여 기준 업무")}>
        <ActionButton
          aria-pressed={tab === "profiles"}
          onClick={() => navigate(() => setTab("profiles"))}
        >
          {t("사원별 기본급")}
        </ActionButton>
        <ActionButton
          aria-pressed={tab === "schedule"}
          onClick={() => navigate(() => setTab("schedule"))}
        >
          {t("급여 지급일정")}
        </ActionButton>
      </nav>
      {tab === "profiles" ? (
        <Profiles canWrite={Boolean(me.fields.salary.write)} />
      ) : (
        <PaySchedulePanel />
      )}
    </>
  );
}

export default function PayProfilesPage() {
  return (
    <PurchaseShell
      title="사원별 급여 기준"
      currentHref="/pay-profiles"
      permission="payroll.manage"
    >
      <Desk />
    </PurchaseShell>
  );
}
