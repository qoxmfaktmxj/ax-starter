"use client";

import { useState, type FormEvent } from "react";
import type { TeamAttendance } from "@/packages/contracts/attendance";
import type {
  WorkRegimePlanDay,
  WorkRegimeReview,
  WorkRegimeTotals,
  WorkRegimeWorkspace,
} from "@/packages/contracts/work-regimes";
import { businessTimeZone } from "@/packages/core/time-zone";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "@/packages/ui/request";
import { column, Table } from "@/packages/grid/Table";
import {
  useDraftGuard,
  useSessionExpiry,
  useGuardedNavigation,
} from "../NavigationGuard";
import { FetchState, PageShell, useMutation } from "../PageShell";
import { AssignmentForm, assignmentLabels } from "./AssignmentForm";
import "@/packages/ui/workspace/forms.css";
import "./work-regimes.css";

const endpoint = "/api/attendance/regimes";
const clockMinutes = (time: string) =>
  Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
function planMinutes(day: WorkRegimePlanDay) {
  return (
    clockMinutes(day.end) -
    clockMinutes(day.start) -
    (day.breakStart && day.breakEnd
      ? clockMinutes(day.breakEnd) - clockMinutes(day.breakStart)
      : 0)
  );
}
const reviewLabels: Record<WorkRegimeReview["status"], string> = {
  PROVISIONAL: "집계 중",
  REVIEW_REQUIRED: "예외 확인 필요",
  READY_FOR_REVIEW: "확정 검토 가능",
};
const metrics: Array<[keyof WorkRegimeTotals, string]> = [
  ["plannedMinutes", "계획 근무(분)"],
  ["actualMinutes", "실제 근무(분)"],
  ["approvedAbsenceMinutes", "승인 부재(분)"],
  ["paidAbsenceMinutes", "유급 부재(분)"],
  ["creditedMinutes", "인정 합계(분)"],
  ["referenceMinutes", "검토 기준(분)"],
  ["referenceExcessMinutes", "기준 초과 검토분"],
];

function EmployeePicker({
  employeeNo,
  select,
}: {
  employeeNo: string;
  select: (value: string) => void;
}) {
  const { t } = useLanguage();
  const unauthorized = useSessionExpiry();
  const [page, setPage] = useState(1);
  const roster = useRemote<TeamAttendance>(
    "/api/attendance/team?page=" + page,
    unauthorized,
  );
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const number = String(
      new FormData(event.currentTarget).get("employeeNo") ?? "",
    ).trim();
    if (number) select(number);
  }
  return (
    <div className="regimeEmployee">
      {roster.data ? (
        <div className="inboxActions">
          <label className="workField">
            {t("소속 사원")}
            <select
              value={
                roster.data.rows.some((row) => row.employeeNo === employeeNo)
                  ? employeeNo
                  : ""
              }
              onChange={(event) => select(event.target.value)}
            >
              <option value="" disabled>
                {t("선택")}
              </option>
              {roster.data.rows.map((row) => (
                <option key={row.employeeNo} value={row.employeeNo}>
                  {row.employeeNo} / {row.name}
                </option>
              ))}
            </select>
          </label>
          {(page > 1 || roster.data.hasNext) && (
            <nav className="inboxActions" aria-label={t("소속 사원 페이지")}>
              <ActionButton
                disabled={page <= 1}
                onClick={() => setPage(page - 1)}
              >
                {t("이전")}
              </ActionButton>
              <span>{page}</span>
              <ActionButton
                disabled={!roster.data.hasNext}
                onClick={() => setPage(page + 1)}
              >
                {t("다음")}
              </ActionButton>
            </nav>
          )}
        </div>
      ) : (
        <FetchState {...roster} />
      )}
      <form className="inboxActions" onSubmit={submit}>
        <TextField label="사번" name="employeeNo" required maxLength={20} />
        <ActionButton type="submit">{t("사원 조회")}</ActionButton>
      </form>
    </div>
  );
}

function intervalTime(minutesFromMidnight: number) {
  return new Date(Math.round(minutesFromMidnight * 60_000))
    .toISOString()
    .slice(11, 23)
    .replace(/:00\.000$|\.000$/, "");
}

function Review({
  data,
  onClosed,
}: {
  data: WorkRegimeWorkspace;
  onClosed: () => void;
}) {
  const { t, language, dateFormat } = useLanguage();
  const mutation = useMutation();
  const navigate = useGuardedNavigation();
  const [confirm, setConfirm] = useState(false);
  const [month, setMonth] = useState("");
  const [evidenceDraft, setEvidenceDraft] = useState("");
  useDraftGuard({
    dirty: Boolean(evidenceDraft),
    busy: mutation.busy,
    recovery: evidenceDraft,
  });
  const review = data.review;
  if (!review)
    return (
      <p role="status">{t("선택한 날짜에 적용된 근로시간제가 없습니다.")}</p>
    );
  const assignment = data.assignments.find(
    (row) => row.id === review.assignmentId,
  )?.assignment;
  const plan = new Map(assignment?.days.map((day) => [day.date, day]));
  const details = assignment
    ? ([
        ["취업규칙 근거", assignment.workRulesRef],
        ["근로자대표 합의 근거", assignment.agreementRef],
        ["합의일", assignment.agreementDate],
        ["임금보전 근거", assignment.wageProtectionRef],
        ["합의 기간 총 근로시간(분)", assignment.agreedTotalMinutes],
        ["표준 1일 근로시간(분)", assignment.standardDayMinutes],
        [
          "의무시간",
          assignment.coreWindow &&
            assignment.coreWindow.start + " - " + assignment.coreWindow.end,
        ],
        [
          "선택 가능시간",
          assignment.flexWindow &&
            assignment.flexWindow.start + " - " + assignment.flexWindow.end,
        ],
      ] as const)
    : [];
  const number = new Intl.NumberFormat(language === "ko" ? "ko-KR" : "en-US");
  const time = new Intl.DateTimeFormat(language === "ko" ? "ko-KR" : "en-US", {
    timeZone: businessTimeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const place = review.periodMonths.some((row) => row.month === month)
    ? month
    : review.periodMonths[0]?.month;
  const reviewable = new Set(review.reviewableIssueCodes);
  const mayFinalize = data.canManage && !data.self && !review.closedAt;
  const canClose = mayFinalize && review.canClose;
  const canResolve = mayFinalize && review.canCloseWithReview;
  const resolution = review.reviewResolution;
  const facts = new Map(review.facts.map((fact) => [fact.date, fact]));
  const days = [...new Set([...plan.keys(), ...facts.keys()])]
    .sort()
    .filter(
      (date) =>
        date >= review.effectiveFrom &&
        date <= review.effectiveTo &&
        (!place || date.startsWith(place)),
    );
  function close(fields?: FormData) {
    if (!review) return;
    void mutation.run(async () => {
      await mutation.send(endpoint + "/settlements", {
        employeeNo: data.employeeNo,
        assignmentId: review.assignmentId,
        version: review.version,
        ...(fields && {
          reviewResolution: {
            acceptedIssueCodes: fields.getAll("acceptedIssueCodes").map(String),
            actionMemo: String(fields.get("actionMemo") ?? ""),
            payrollReviewMemo: String(fields.get("payrollReviewMemo") ?? ""),
          },
        }),
      });
      setConfirm(false);
      setEvidenceDraft("");
      onClosed();
    });
  }
  return (
    <>
      <section className="inboxPanel" aria-label={t("기간 정산")}>
        <h2>{t("기간 정산")}</h2>
        <p>
          {t(assignmentLabels[review.kind])} / {review.from} ~ {review.to}
        </p>
        {(review.from !== review.effectiveFrom ||
          review.to !== review.effectiveTo) && (
          <p>
            {t("실제 정산 범위")} {review.effectiveFrom} ~ {review.effectiveTo}
          </p>
        )}
        {review.closedAt ? (
          <p>
            {t("기간 확정 완료")} /{" "}
            <time dateTime={review.closedAt}>
              {dateFormat.format(new Date(review.closedAt))}
            </time>
          </p>
        ) : (
          <p>{t(reviewLabels[review.status])}</p>
        )}
        <dl className="regimeMetrics">
          {metrics.map(([key, label]) => (
            <div key={key}>
              <dt>{t(label)}</dt>
              <dd>{number.format(review[key])}</dd>
            </div>
          ))}
        </dl>
        {details.some(([, value]) => value) && (
          <details>
            <summary>{t("배정 조건")}</summary>
            <dl className="regimeMetrics">
              {details.map(([label, value]) =>
                value ? (
                  <div key={label}>
                    <dt>{t(label)}</dt>
                    <dd>{value}</dd>
                  </div>
                ) : null,
              )}
            </dl>
          </details>
        )}
        <p>
          {t(
            "기준 초과 검토분은 근로시간 확인에 사용합니다. 수당은 별도 기준과 승인 절차를 적용합니다.",
          )}
        </p>
        {review.issues.length > 0 && (
          <section aria-label={t("정산 예외")}>
            <h3>{t("정산 예외")}</h3>
            <ul>
              {review.issues.map((issue, index) => (
                <li key={index}>
                  {issue.date && issue.date + " / "}
                  {t(issue.message)}
                  {issue.uncoveredWindows?.length
                    ? " / " +
                      issue.uncoveredWindows
                        .map(
                          ({ start, end }) =>
                            intervalTime(start) + " ~ " + intervalTime(end),
                        )
                        .join(", ")
                    : null}
                  {resolution?.acceptedIssueCodes.includes(issue.code) &&
                    " / " + t("근거 검토 완료")}
                </li>
              ))}
            </ul>
          </section>
        )}
        {resolution && (
          <section aria-label={t("확정된 예외 검토 근거")}>
            <h3>{t("확정된 예외 검토 근거")}</h3>
            <dl className="regimeEvidence">
              <div>
                <dt>{t("조치 근거")}</dt>
                <dd>{resolution.actionMemo}</dd>
              </div>
              <div>
                <dt>{t("급여 검토 근거")}</dt>
                <dd>{resolution.payrollReviewMemo}</dd>
              </div>
            </dl>
          </section>
        )}
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        {canClose &&
          (confirm ? (
            <div
              className="inboxActions"
              role="group"
              aria-label={t("기간 정산 확정")}
            >
              <p>{t("확정 시 현재 계획, 집계와 예외 검토를 보존합니다.")}</p>
              <ActionButton
                onClick={() => setConfirm(false)}
                disabled={mutation.busy}
              >
                {t("취소")}
              </ActionButton>
              <ActionButton
                onClick={() => close()}
                primary
                pending={mutation.busy}
              >
                {t("기간 확정 실행")}
              </ActionButton>
            </div>
          ) : (
            <div>
              <ActionButton onClick={() => setConfirm(true)} primary>
                {t("기간 정산 확정")}
              </ActionButton>
            </div>
          ))}
        {canResolve &&
          (confirm ? (
            <form
              className="regimeForm"
              aria-label={t("예외 검토 후 기간 확정")}
              onSubmit={(event) => {
                event.preventDefault();
                close(new FormData(event.currentTarget));
              }}
              onChange={(event) =>
                setEvidenceDraft(
                  Array.from(new FormData(event.currentTarget).values())
                    .filter(Boolean)
                    .join(" / "),
                )
              }
            >
              <p>
                {t(
                  "서버가 제시한 검토 항목을 확인하고 조치 및 급여 검토 근거를 남기세요.",
                )}
              </p>
              <fieldset disabled={mutation.busy}>
                <legend>{t("확정할 검토 항목")}</legend>
                {[...reviewable].map((code) => (
                  <label key={code} className="regimeCheck">
                    <input
                      type="checkbox"
                      name="acceptedIssueCodes"
                      value={code}
                      required
                    />
                    {t(
                      review.issues.find((issue) => issue.code === code)
                        ?.message ?? code,
                    )}
                  </label>
                ))}
                <label className="workField">
                  {t("조치 근거")}
                  <textarea name="actionMemo" maxLength={2000} required />
                </label>
                <label className="workField">
                  {t("급여 검토 근거")}
                  <textarea
                    name="payrollReviewMemo"
                    maxLength={2000}
                    required
                  />
                </label>
              </fieldset>
              <div className="inboxActions">
                <ActionButton
                  disabled={mutation.busy}
                  onClick={() =>
                    navigate(() => {
                      setConfirm(false);
                      setEvidenceDraft("");
                    })
                  }
                >
                  {t("취소")}
                </ActionButton>
                <ActionButton type="submit" primary pending={mutation.busy}>
                  {t("검토 근거 저장 및 확정")}
                </ActionButton>
              </div>
            </form>
          ) : (
            <div>
              <ActionButton primary onClick={() => setConfirm(true)}>
                {t("예외 검토 후 기간 확정")}
              </ActionButton>
            </div>
          ))}
      </section>
      <Table
        title="달별 정산"
        columns={[
          column("period", "정산 월"),
          ...metrics.map(([key, label]) => column(key, label)),
        ]}
        rows={review.periodMonths.map((row) => ({
          ...row,
          id: row.month,
          period: row.month,
        }))}
      />
      {review.periodMonths.reduce(
        (sum, row) => sum + row.referenceMinutes,
        0,
      ) !== review.referenceMinutes && (
        <p className="benefitHint">
          {t(
            "검토 기준은 각 구간의 일수로 계산해 분 미만을 버립니다. 월별 표시값의 합과 전체 기간 값에 차이가 날 수 있습니다.",
          )}
        </p>
      )}
      {review.monthlyReviews.length > 0 && (
        <Table
          title="월별 한도 검토"
          columns={[
            column("period", "검토 기간"),
            ...metrics.map(([key, label]) => column(key, label)),
          ]}
          rows={review.monthlyReviews.map((row) => ({
            ...row,
            id: row.from,
            period: row.from + " ~ " + row.to,
          }))}
        />
      )}
      {review.periodMonths.length > 1 && (
        <label className="workField regimeMonth">
          {t("일별 내역 조회 월")}
          <select
            aria-label={t("일별 내역 조회 월")}
            value={place}
            onChange={(event) => setMonth(event.target.value)}
          >
            {review.periodMonths.map((row) => (
              <option value={row.month} key={row.month}>
                {row.month}
              </option>
            ))}
          </select>
        </label>
      )}
      <Table
        title="일별 계획과 실제"
        columns={[
          column("date", "근무일"),
          column("plan", "계획 시각"),
          column("time", "타각 시각"),
          column("planned", "계획 근무(분)"),
          column("actual", "실제 근무(분)"),
          column("difference", "실제 - 계획(분)"),
          column("approvedAbsence", "승인 부재(분)"),
          column("paidAbsence", "유급 부재(분)"),
          column("state", "상태"),
        ]}
        rows={days.map((date) => {
          const fact = facts.get(date);
          const work = plan.get(date);
          const planned = work ? planMinutes(work) : 0;
          const start = fact?.first ? time.format(new Date(fact.first)) : "-";
          const end = fact?.last ? time.format(new Date(fact.last)) : "-";
          return {
            id: date,
            date,
            plan: work ? work.start + " - " + work.end : "-",
            planned,
            time: start + " / " + end,
            actual: fact?.actualMinutes ?? "-",
            approvedAbsence: fact
              ? (fact.approvedAbsenceMinutes ?? fact.paidAbsenceMinutes)
              : "-",
            difference: fact ? fact.actualMinutes - planned : "-",
            paidAbsence: fact?.paidAbsenceMinutes ?? "-",
            state: t(
              !fact
                ? "예정"
                : fact.status === "CONFIRMED"
                  ? "집계 확인"
                  : "기록 확인 필요",
            ),
          };
        })}
      />
    </>
  );
}

function Desk() {
  const { t } = useLanguage();
  const unauthorized = useSessionExpiry();
  const navigate = useGuardedNavigation();
  const [mode, setMode] = useState<"self" | "manage">("self");
  const [employeeNo, setEmployeeNo] = useState("");
  const [date, setDate] = useState("");
  const [edit, setEdit] = useState(false);
  const [notice, setNotice] = useState("");
  const [manager, setManager] = useState<boolean | null>(null);
  const params = new URLSearchParams();
  if (mode === "manage" && employeeNo) params.set("employeeNo", employeeNo);
  if (date) params.set("date", date);
  const remote = useRemote<WorkRegimeWorkspace>(
    endpoint + "?" + params,
    unauthorized,
  );
  const data = remote.data;
  const canManage = data?.canManage ?? manager;
  function selectEmployee(value: string) {
    navigate(() => {
      setEmployeeNo(value);
      setDate("");
      setNotice("");
    });
  }
  function show(value: "self" | "manage") {
    if (value === mode) return;
    navigate(() => {
      setManager(Boolean(canManage));
      setMode(value);
      setEmployeeNo("");
      setDate("");
      setNotice("");
      setEdit(false);
    });
  }
  const detail = mode === "self" || Boolean(employeeNo);
  return (
    <>
      <section className="inboxPanel" aria-label={t("근로시간제 조회")}>
        {canManage && (
          <nav className="inboxActions" aria-label={t("근로시간제 업무")}>
            <ActionButton
              aria-pressed={mode === "self"}
              onClick={() => show("self")}
            >
              {t("내 배정과 정산")}
            </ActionButton>
            <ActionButton
              aria-pressed={mode === "manage"}
              onClick={() => show("manage")}
            >
              {t("사원 배정과 정산")}
            </ActionButton>
          </nav>
        )}
        {mode === "manage" && (
          <EmployeePicker employeeNo={employeeNo} select={selectEmployee} />
        )}
        {detail && data && (
          <div className="inboxActions">
            <strong>
              {data.employeeNo} / {data.name}
            </strong>
            <label className="workField">
              {t("기준일")}{" "}
              <input
                type="date"
                value={date || data.today}
                onChange={(event) => {
                  const value = event.target.value;
                  navigate(() => {
                    setDate(value);
                    setNotice("");
                  });
                }}
              />
            </label>
            <ActionButton onClick={() => navigate(remote.reload)}>
              {t("새로고침")}
            </ActionButton>
            {mode === "manage" && data.canManage && !data.self && (
              <ActionButton onClick={() => setEdit(true)} primary>
                {t("근로시간제 배정")}
              </ActionButton>
            )}
          </div>
        )}
      </section>
      {notice && <p role="status">{t(notice)}</p>}
      {(!data || remote.error) && <FetchState {...remote} />}
      {detail &&
        data &&
        (edit ? (
          <AssignmentForm
            employeeNo={data.employeeNo}
            onClose={() => setEdit(false)}
            saved={(start) => {
              setDate(start);
              setEdit(false);
              setNotice("근로시간제를 배정했습니다.");
              remote.reload();
            }}
          />
        ) : (
          <>
            <GridPanel title="근로시간제 배정 내역">
              {!data.assignments.length ? (
                <p className="regimeList">
                  {t("배정된 근로시간제가 없습니다.")}
                </p>
              ) : (
                <ul className="regimeList">
                  {data.assignments.map(({ id, assignment }) => (
                    <li key={id}>
                      <ActionButton
                        aria-pressed={data.review?.assignmentId === id}
                        onClick={() => {
                          setDate(assignment.from);
                          setNotice("");
                        }}
                      >
                        {t(assignmentLabels[assignment.kind])} /{" "}
                        {assignment.from} ~ {assignment.to}
                      </ActionButton>
                    </li>
                  ))}
                </ul>
              )}
            </GridPanel>
            <Review
              key={data.review?.version}
              data={data}
              onClosed={() => {
                setNotice("기간 정산을 확정했습니다.");
                remote.reload();
              }}
            />
          </>
        ))}
    </>
  );
}

export default function WorkRegimesPage() {
  return (
    <PageShell
      title="근로시간제"
      currentHref="/work-regimes"
      permission="attendance.self"
    >
      <Desk />
    </PageShell>
  );
}
