"use client";
import { useRef, useState, type FormEvent } from "react";
import {
  useLanguage,
  formatMessage,
} from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { shiftDay } from "@/packages/core/day-work";
import {
  businessDate,
  businessTimeZone,
  businessUtcOffset,
} from "@/packages/core/time-zone";
import type {
  WorkSheet,
  WorkCommand,
  WorkDay,
  DayStatus,
  ExtraPunch,
} from "@/packages/contracts/day-work";
import { punchKinds } from "@/packages/contracts/attendance";
import { postJson, useRemote } from "@/packages/ui/request";
import { clientUuid } from "../clientUuid";
import { calendarLabels } from "./WorkCalendarPanel";
import "./day-work.css";

const labels: Record<DayStatus, string> = {
  unassigned: "미배정",
  rest: "휴무",
  planned: "근무 예정",
  missing: "타각 누락",
  open: "퇴근 미확정",
  unscheduled: "휴무일 근무",
  review: "확인 필요",
  complete: "기록 완료",
  leave: "휴가",
};
const kinds = {
  IN: "출근",
  BREAK: "휴게 시작",
  RESUME: "근무 복귀",
  OUT: "퇴근",
};
const weekdays = ["월", "화", "수", "목", "금", "토", "일"];
const time = (iso: string | null) =>
  iso
    ? new Intl.DateTimeFormat("en-GB", {
        timeZone: businessTimeZone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(new Date(iso))
    : "-";
type Save = (cmd: WorkCommand) => Promise<boolean>;
function Assignment({
  sheet,
  save,
  busy,
}: {
  sheet: WorkSheet;
  save: Save;
  busy: boolean;
}) {
  const { t } = useLanguage();
  const [off, setOff] = useState<string[]>([]),
    [offDate, setOffDate] = useState(""),
    [hasBreak, setHasBreak] = useState(true),
    [overnight, setOvernight] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget),
      v = (k: string) => String(f.get(k) ?? "");
    await save({
      type: "assign",
      id: clientUuid(),
      employeeNo: sheet.employeeNo,
      plan: {
        from: v("from"),
        to: v("to"),
        weekdays: f.getAll("weekday").map(Number),
        start: v("start"),
        end: v("end"),
        breakStart: hasBreak ? v("breakStart") : null,
        breakEnd: hasBreak ? v("breakEnd") : null,
        ...(overnight
          ? {
              endDayOffset: 1 as const,
              ...(hasBreak && {
                breakStartDayOffset:
                  f.get("breakStartDayOffset") === "1"
                    ? (1 as const)
                    : (0 as const),
                breakEndDayOffset:
                  f.get("breakEndDayOffset") === "1"
                    ? (1 as const)
                    : (0 as const),
              }),
            }
          : {}),
        daysOff: off,
      },
    });
  }
  return (
    <form className="dayWorkForm" onSubmit={submit}>
      <h3>{t("주간근무 배정")}</h3>
      <div className="dayWorkFields">
        <label>
          {t("적용 시작일")}
          <input name="from" type="date" required defaultValue={sheet.date} />
        </label>
        <label>
          {t("적용 종료일")}
          <input name="to" type="date" required defaultValue={sheet.date} />
        </label>
      </div>
      <fieldset>
        <legend>{t("근무 요일")}</legend>
        {weekdays.map((s, i) => (
          <label key={s}>
            <input
              name="weekday"
              type="checkbox"
              value={i + 1}
              defaultChecked={i < 5}
            />
            {t(s)}
          </label>
        ))}
      </fieldset>
      <div className="dayWorkFields">
        <label>
          {t("예정 출근")}
          <input name="start" type="time" required defaultValue="09:00" />
        </label>
        <label>
          {t("예정 퇴근")}
          <input name="end" type="time" required defaultValue="18:00" />
        </label>
      </div>
      <label>
        <input
          type="checkbox"
          checked={overnight}
          onChange={(event) => setOvernight(event.target.checked)}
        />{" "}
        {t("퇴근이 익일입니다.")}
      </label>
      {overnight && (
        <p className="dayWorkNote">
          {t(
            "근무일은 출근 예정일입니다. 자정을 넘는 휴게는 시작일과 종료일을 각각 선택하세요.",
          )}
        </p>
      )}
      <label>
        <input
          type="checkbox"
          checked={hasBreak}
          onChange={(e) => setHasBreak(e.target.checked)}
        />{" "}
        {t("예정 휴게 지정")}
      </label>
      {hasBreak && (
        <div className="dayWorkFields">
          {overnight && (
            <label>
              {t("휴게 시작일 구분")}{" "}
              <select
                name="breakStartDayOffset"
                aria-label={t("휴게 시작일 구분")}
                defaultValue="0"
              >
                <option value="0">{t("근무일 당일")}</option>
                <option value="1">{t("익일")}</option>
              </select>
            </label>
          )}
          <label>
            {t("휴게 시작 시각")}
            <input
              name="breakStart"
              type="time"
              required
              defaultValue="12:00"
            />
          </label>
          {overnight && (
            <label>
              {t("휴게 종료일 구분")}{" "}
              <select
                name="breakEndDayOffset"
                aria-label={t("휴게 종료일 구분")}
                defaultValue="0"
              >
                <option value="0">{t("근무일 당일")}</option>
                <option value="1">{t("익일")}</option>
              </select>
            </label>
          )}
          <label>
            {t("휴게 종료 시각")}
            <input name="breakEnd" type="time" required defaultValue="13:00" />
          </label>
        </div>
      )}
      <div>
        <label>
          {t("추가 휴무일")}{" "}
          <input
            type="date"
            value={offDate}
            onChange={(e) => setOffDate(e.target.value)}
          />
        </label>{" "}
        <ActionButton
          disabled={!offDate || off.includes(offDate)}
          onClick={() => {
            setOff([...off, offDate].sort());
            setOffDate("");
          }}
        >
          {t("날짜 추가")}
        </ActionButton>
        {off.map((day) => (
          <p key={day}>
            {day}{" "}
            <ActionButton onClick={() => setOff(off.filter((d) => d !== day))}>
              {t("제거")}
            </ActionButton>
          </p>
        ))}
      </div>
      <ActionButton primary type="submit" disabled={busy}>
        {t("근무표 배정")}
      </ActionButton>
    </form>
  );
}
function CorrectionForm({
  date,
  plan,
  save,
  busy,
}: {
  date: string;
  plan: WorkDay["plan"];
  save: Save;
  busy: boolean;
}) {
  const { t } = useLanguage();
  const overnight = plan?.endDayOffset === 1;
  const defaultEntry: ExtraPunch = {
    kind: "OUT",
    time: plan?.end ?? "18:00",
    ...(overnight && { dayOffset: 1 as const }),
  };
  const [entries, setEntries] = useState<ExtraPunch[]>([defaultEntry]),
    [reason, setReason] = useState("");
  return (
    <form
      className="dayWorkForm"
      onSubmit={async (e) => {
        e.preventDefault();
        await save({
          type: "request",
          id: clientUuid(),
          day: date,
          reason,
          entries,
        });
      }}
    >
      <h3>
        {t("누락 타각 신청")} / {date}
      </h3>
      {entries.map((entry, i) => (
        <div className="dayWorkFields" key={i}>
          <label>
            {t("타각 종류")}
            <select
              value={entry.kind}
              onChange={(e) =>
                setEntries(
                  entries.map((v, j) =>
                    i === j
                      ? { ...v, kind: e.target.value as ExtraPunch["kind"] }
                      : v,
                  ),
                )
              }
            >
              {punchKinds.map((k) => (
                <option key={k} value={k}>
                  {t(kinds[k])}
                </option>
              ))}
            </select>
          </label>
          {overnight && (
            <label>
              {t("타각 날짜")}
              <select
                aria-label={t("타각 날짜")}
                value={entry.dayOffset ?? 0}
                onChange={(event) => {
                  const dayOffset = event.target.value === "1" ? 1 : 0;
                  setEntries(
                    entries.map((value, j) =>
                      i === j ? { ...value, dayOffset } : value,
                    ),
                  );
                }}
              >
                <option value="0">
                  {date} / {t("근무일 당일")}
                </option>
                <option value="1">
                  {shiftDay(date, 1)} / {t("익일")}
                </option>
              </select>
            </label>
          )}
          <label>
            {t("누락 시각")}
            <input
              type="time"
              required
              value={entry.time}
              onChange={(e) =>
                setEntries(
                  entries.map((v, j) =>
                    i === j ? { ...v, time: e.target.value } : v,
                  ),
                )
              }
            />
          </label>
          {entries.length > 1 && (
            <ActionButton
              onClick={() => setEntries(entries.filter((_, j) => i !== j))}
            >
              {t("제거")}
            </ActionButton>
          )}
        </div>
      ))}
      <ActionButton
        disabled={entries.length >= 12}
        onClick={() => setEntries([...entries, defaultEntry])}
      >
        {t("타각 추가")}
      </ActionButton>
      <label>
        {t("정정 사유")}
        <textarea
          required
          maxLength={500}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
      <ActionButton primary type="submit" disabled={busy || !reason.trim()}>
        {t("정정 신청 제출")}
      </ActionButton>
    </form>
  );
}
function Report({ days, monthView }: { days: WorkDay[]; monthView: boolean }) {
  const { t } = useLanguage();
  function displayedClock(original: string, value: string | null) {
    if (!value) return "-";
    const date = businessDate(new Date(value));
    return (date === original ? "" : date + " ") + time(value);
  }
  function deviation(
    date: string,
    expected: string,
    actual: string | null,
    offset = 0,
  ) {
    if (!actual) return "";
    const diff = Math.trunc(
      (Date.parse(actual) -
        Date.parse(
          shiftDay(date, offset) + "T" + expected + ":00" + businessUtcOffset,
        )) /
        60000,
    );
    return diff === 0 ? "" : (diff > 0 ? "+" : "") + diff;
  }
  return (
    <div className="dayWorkTable">
      <table>
        <thead>
          <tr>
            {[
              "근무일",
              "예정 출퇴근",
              "실제 출퇴근",
              "예정 / 실제 (분)",
              "차이 (분)",
              "상태",
            ].map((h) => (
              <th key={h}>{t(h)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {days.map((d) => {
            const actual = Math.floor(d.workedMs / 60000),
              diff = actual - (d.planned - (d.leaveMinutes ?? 0));
            return (
              <tr key={d.date}>
                <th scope="row">{d.date.slice(5)}</th>
                <td data-label={t("예정 출퇴근")}>
                  {d.plan && d.scheduled
                    ? d.plan.start +
                      " - " +
                      (d.plan.endDayOffset === 1 ? t("익일") + " " : "") +
                      d.plan.end
                    : "-"}
                </td>
                <td data-label={t("실제 출퇴근")}>
                  {d.first || d.last
                    ? displayedClock(d.date, d.first) +
                      " - " +
                      displayedClock(d.date, d.last)
                    : "-"}
                  {d.scheduled &&
                    !d.leaveMinutes &&
                    d.plan &&
                    (deviation(d.date, d.plan.start, d.first) ||
                      deviation(
                        d.date,
                        d.plan.end,
                        d.last,
                        d.plan.endDayOffset,
                      )) && (
                      <small className="dayWorkDeviation">
                        {[
                          deviation(d.date, d.plan.start, d.first),
                          deviation(
                            d.date,
                            d.plan.end,
                            d.last,
                            d.plan.endDayOffset,
                          ),
                        ]
                          .map((v, i) =>
                            v
                              ? t(i === 0 ? "출근" : "퇴근") + " " + v + t("분")
                              : "",
                          )
                          .filter(Boolean)
                          .join(" / ")}
                      </small>
                    )}
                </td>
                <td data-label={t("예정 / 실제 (분)")}>
                  <span>
                    {d.planned} / {actual}
                  </span>
                  {d.nightWorkedMs != null && (
                    <small className="dayWorkDeviation">
                      {t("근무일 야간")} {Math.floor(d.nightWorkedMs / 60000)}
                      {t("분")}
                    </small>
                  )}
                  {monthView && d.calendarWorkedMs != null && (
                    <small className="dayWorkDeviation">
                      {t("달력일 실제 근무")}{" "}
                      {Math.floor(d.calendarWorkedMs / 60000)}
                      {t("분")}
                      {d.calendarNightWorkedMs != null &&
                        " / " +
                          t("달력일 야간") +
                          " " +
                          Math.floor(d.calendarNightWorkedMs / 60000) +
                          t("분")}
                    </small>
                  )}
                  {d.sourceWorkDates?.some((value) => value !== d.date) && (
                    <small className="dayWorkDeviation">
                      {t("원 근무일")} {d.sourceWorkDates.join(", ")}
                    </small>
                  )}
                  {!!d.leaveMinutes && (
                    <small className="dayWorkDeviation">
                      {t("인정 휴가")} {d.leaveMinutes}
                      {t("분")}
                    </small>
                  )}
                </td>
                <td data-label={t("차이 (분)")}>
                  {diff > 0 ? "+" : ""}
                  {diff}
                </td>
                <td data-label={t("상태")}>
                  {t(labels[d.status])}
                  {d.calendar && (
                    <small className="dayWorkDeviation">
                      {t(calendarLabels[d.calendar.kind])} / {d.calendar.name}
                    </small>
                  )}
                  {!!d.events.length && (
                    <details>
                      <summary>{t("기록")}</summary>
                      {d.events.map((e, i) => (
                        <div key={i}>
                          {displayedClock(d.date, e.at)} {t(kinds[e.kind])}
                          {e.corrected ? " (" + t("승인 정정") + ")" : ""}
                        </div>
                      ))}
                    </details>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
export function DayWorkPanel({
  employeeNo,
  initialDate,
  review,
  onBack,
}: {
  employeeNo: string | null;
  initialDate: string;
  review: boolean;
  onBack: () => void;
}) {
  const { t } = useLanguage();
  const [date, setDate] = useState(initialDate),
    [tab, setTab] = useState(review ? "정정 신청" : "주간 집계"),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false),
    [confirm, setConfirm] = useState(false);
  const [allDays, setAllDays] = useState(false);
  const active = useRef(false),
    attempt = useRef({ key: "", id: "" });
  const params = new URLSearchParams();
  if (date) params.set("date", date);
  if (employeeNo !== null) params.set("employeeNo", employeeNo);
  const result = useRemote<WorkSheet>(
      "/api/attendance/work?" + params.toString(),
    ),
    sheet = result.data;
  const manager = employeeNo !== null;
  function changeDate(next: string) {
    setDate(next);
    setConfirm(false);
    setNotice("");
    setError("");
  }
  const save: Save = async (cmd) => {
    if (active.current) return false;
    active.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    if (cmd.type === "assign" || cmd.type === "request") {
      const key = JSON.stringify({ ...cmd, id: "" });
      if (key !== attempt.current.key) attempt.current = { key, id: cmd.id };
      cmd.id = attempt.current.id;
    }
    try {
      await postJson("/api/attendance/work", cmd);
      attempt.current = { key: "", id: "" };
      setConfirm(false);
      setNotice(
        t(
          cmd.type === "assign"
            ? "근무표를 배정했습니다."
            : cmd.type === "request"
              ? "정정을 신청했습니다."
              : cmd.type === "close"
                ? "월 마감을 완료했습니다."
                : "정정 신청을 처리했습니다.",
        ),
      );
      result.reload();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      active.current = false;
      setBusy(false);
    }
  };
  const pending =
    sheet?.corrections.filter(
      (c) => c.status === "pending" && c.day.startsWith(sheet.date.slice(0, 7)),
    ).length ?? 0;
  const monthView = tab === "월 마감";
  const total = sheet && (monthView ? sheet.monthly : sheet.weekly);
  const correctionPlan =
    sheet?.week.find((day) => day.date === sheet.date)?.plan ?? null;
  function hours(n: number) {
    return formatMessage(t("{0}시간 {1}분"), [Math.floor(n / 60), n % 60]);
  }
  return (
    <section className="dayWork" aria-label={t("근무표와 정산")}>
      <header className="attendanceHeader">
        <h2>{t("근무표와 정산")}</h2>
        <ActionButton onClick={onBack}>{t("타각 화면으로")}</ActionButton>
      </header>
      <div className="dayWorkControls">
        <strong>
          {sheet?.name} {sheet?.employeeNo}
        </strong>
        <label>
          {t("기준일")}{" "}
          <input
            type="date"
            value={date || sheet?.date || ""}
            onChange={(e) => changeDate(e.target.value)}
          />
        </label>
        <ActionButton
          onClick={() => {
            setError("");
            result.reload();
          }}
        >
          {t("새로고침")}
        </ActionButton>
      </div>
      <div
        className="dayWorkTabs"
        role="group"
        aria-label={t("근태 정산 메뉴")}
      >
        {["주간 집계", "정정 신청", "근무표", "월 마감"].map((v) => (
          <ActionButton
            key={v}
            aria-pressed={v === tab}
            onClick={() => {
              setTab(v);
              setConfirm(false);
              setError("");
              setNotice("");
            }}
          >
            {t(v)}
            {v === "정정 신청" && pending ? " (" + pending + ")" : ""}
          </ActionButton>
        ))}
      </div>
      {notice && <p role="status">{notice}</p>}
      {(error || result.error) && (
        <p role="alert">{t(error || result.error || "")}</p>
      )}
      {!sheet && !result.error && (
        <p role="status">{t("근태 기록을 불러오는 중입니다.")}</p>
      )}
      {sheet && (
        <>
          {(monthView || tab === "주간 집계") && total && (
            <>
              <div className="dayWorkPeriod">
                <h3>
                  {monthView
                    ? sheet.date.slice(0, 7)
                    : sheet.week[0].date + " ~ " + sheet.week[6].date}
                </h3>
                {!monthView && (
                  <div>
                    <ActionButton
                      onClick={() => changeDate(shiftDay(sheet.date, -7))}
                    >
                      {t("이전 주")}
                    </ActionButton>{" "}
                    <ActionButton
                      onClick={() => changeDate(shiftDay(sheet.date, 7))}
                    >
                      {t("다음 주")}
                    </ActionButton>
                  </div>
                )}
              </div>
              <dl className="dayWorkTotals">
                {[
                  ["예정 근무", hours(total.planned)],
                  ["타각 근무", hours(total.worked)],
                  ...(total.nightWorkedMinutes == null
                    ? []
                    : [["근무일 야간", hours(total.nightWorkedMinutes)]]),
                  ...(monthView && total.calendarWorkedMinutes != null
                    ? [["달력일 실제 근무", hours(total.calendarWorkedMinutes)]]
                    : []),
                  ...(monthView && total.calendarNightWorkedMinutes != null
                    ? [["달력일 야간", hours(total.calendarNightWorkedMinutes)]]
                    : []),
                  ...(total.leaveMinutes
                    ? [["인정 휴가", hours(total.leaveMinutes)]]
                    : []),
                  ["미확정 일수", String(total.issues)],
                ].map(([k, v]) => (
                  <div key={k}>
                    <dt>{t(k)}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
              {monthView && (
                <div className="dayWorkClosing">
                  {sheet.closedAt ? (
                    <>
                      <strong>{t("마감 완료")}</strong>
                      <time dateTime={sheet.closedAt}>
                        {new Intl.DateTimeFormat("sv-SE", {
                          timeZone: businessTimeZone,
                          dateStyle: "short",
                          timeStyle: "short",
                        }).format(new Date(sheet.closedAt))}{" "}
                        KST
                      </time>
                    </>
                  ) : (
                    <>
                      <span>
                        {t("마감 전")}
                        {pending ? " / " + t("승인 대기") + " " + pending : ""}
                      </span>
                      {manager &&
                        (confirm ? (
                          <>
                            <span>
                              {t("마감하면 이 달의 근무표와 정정이 잠깁니다.")}
                            </span>
                            <ActionButton
                              primary
                              disabled={busy}
                              onClick={() =>
                                void save({
                                  type: "close",
                                  employeeNo: sheet.employeeNo,
                                  month: sheet.date.slice(0, 7),
                                  version: sheet.version,
                                })
                              }
                            >
                              {t("마감 확정")}
                            </ActionButton>
                            <ActionButton onClick={() => setConfirm(false)}>
                              {t("취소")}
                            </ActionButton>
                          </>
                        ) : (
                          <ActionButton
                            disabled={!sheet.canClose || busy}
                            onClick={() => setConfirm(true)}
                          >
                            {t("이 달 마감")}
                          </ActionButton>
                        ))}
                      {!sheet.canClose && manager && (
                        <small>
                          {t(
                            "종료된 월에 배정 근무일이 있고 미확정 일자와 대기 신청이 없어야 마감할 수 있습니다.",
                          )}
                        </small>
                      )}
                    </>
                  )}
                </div>
              )}
              {monthView && (
                <label className="dayWorkShow">
                  <input
                    type="checkbox"
                    checked={allDays}
                    onChange={(e) => setAllDays(e.target.checked)}
                  />{" "}
                  {t("미배정일도 표시")}
                </label>
              )}
              <p className="dayWorkNote">
                {t("실제 시간은 종료가 확인된 근무 구간만 합산합니다.")}
              </p>
              <Report
                monthView={monthView}
                days={
                  monthView
                    ? allDays
                      ? sheet.month
                      : sheet.month.filter(
                          (d) =>
                            d.status !== "unassigned" ||
                            d.calendar ||
                            (d.calendarWorkedMs ?? 0) > 0,
                        )
                    : sheet.week
                }
              />
            </>
          )}
          {tab === "근무표" && (
            <>
              <h3>{t("배정 내역")}</h3>
              {sheet.plans.length ? (
                sheet.plans.map((p) => (
                  <p key={p.from}>
                    {p.from} ~ {p.to} /{" "}
                    {p.weekdays.map((n) => t(weekdays[n - 1])).join(", ")} /{" "}
                    {p.start} - {p.endDayOffset === 1 ? t("익일") + " " : ""}
                    {p.end}
                    {p.breakStart
                      ? " / " +
                        t("휴게") +
                        " " +
                        (p.breakStartDayOffset === 1 ? t("익일") + " " : "") +
                        p.breakStart +
                        " - " +
                        (p.breakEndDayOffset === 1 ? t("익일") + " " : "") +
                        p.breakEnd
                      : ""}
                    {p.daysOff.length
                      ? " / " + t("추가 휴무일") + " " + p.daysOff.join(", ")
                      : ""}
                  </p>
                ))
              ) : (
                <p>{t("이 기간에 배정된 근무표가 없습니다.")}</p>
              )}
              {manager && !sheet.closedAt && (
                <Assignment
                  key={sheet.date}
                  sheet={sheet}
                  save={save}
                  busy={busy}
                />
              )}
            </>
          )}
          {tab === "정정 신청" && (
            <>
              <h3>{t("정정 처리 내역")}</h3>
              {sheet.corrections.length ? (
                sheet.corrections.map((c) => (
                  <article className="dayWorkCorrection" key={c.id}>
                    <strong>
                      {c.day} /{" "}
                      {t(
                        {
                          pending: "승인 대기",
                          approved: "승인 완료",
                          rejected: "반려",
                        }[c.status],
                      )}
                    </strong>
                    <p>
                      {c.entries
                        .map(
                          (e) =>
                            t(kinds[e.kind]) +
                            " " +
                            (e.dayOffset === 1
                              ? shiftDay(c.day, 1) + " "
                              : "") +
                            e.time,
                        )
                        .join(", ")}
                    </p>
                    <p>{c.reason}</p>
                    {manager && !sheet.self && c.status === "pending" && (
                      <div>
                        <ActionButton
                          primary
                          disabled={busy}
                          onClick={() =>
                            void save({
                              type: "decide",
                              id: c.id,
                              employeeNo: sheet.employeeNo,
                              approve: true,
                            })
                          }
                        >
                          {t("승인")}
                        </ActionButton>{" "}
                        <ActionButton
                          disabled={busy}
                          onClick={() =>
                            void save({
                              type: "decide",
                              id: c.id,
                              employeeNo: sheet.employeeNo,
                              approve: false,
                            })
                          }
                        >
                          {t("반려")}
                        </ActionButton>
                      </div>
                    )}
                  </article>
                ))
              ) : (
                <p>{t("이 기간에 정정 신청이 없습니다.")}</p>
              )}
              {!manager &&
                sheet.date <= sheet.today &&
                !sheet.closedAt &&
                !sheet.corrections.some(
                  (c) => c.day === sheet.date && c.status === "pending",
                ) && (
                  <CorrectionForm
                    key={sheet.date}
                    date={sheet.date}
                    plan={correctionPlan}
                    save={save}
                    busy={busy}
                  />
                )}
            </>
          )}
        </>
      )}
    </section>
  );
}
