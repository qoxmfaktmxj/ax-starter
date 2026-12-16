"use client";
import { useEffect, useRef, useState } from "react";
import type {
  AttendanceState,
  MyAttendance,
  TeamAttendance,
  PunchKind,
  Punch,
} from "@/packages/contracts/attendance";
import { nextPunches } from "@/packages/core/attendance";
import { businessTimeZone } from "@/packages/core/time-zone";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { clientUuid } from "../clientUuid";
import { postJson, useRemote } from "@/packages/ui/request";

import { DayWorkPanel } from "./DayWorkPanel";
import { WorkCalendarPanel } from "./WorkCalendarPanel";

const actions: Record<PunchKind, string> = {
  IN: "출근",
  BREAK: "휴게 시작",
  RESUME: "근무 복귀",
  OUT: "퇴근",
};
const states: Record<AttendanceState, string> = {
  off: "근무 종료",
  working: "근무 중",
  break: "휴게 중",
};
const clock = new Intl.DateTimeFormat("en-GB", {
  timeZone: businessTimeZone,
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
function EventList({ events }: { events: Punch[] }) {
  const { t } = useLanguage();
  return (
    <ol className="attendanceEvents">
      {events.map((e) => (
        <li key={e.id}>
          <span>
            {t(actions[e.kind])}
            {e.corrected ? " (" + t("승인 정정") + ")" : ""}
          </span>
          <time dateTime={e.at}>{clock.format(new Date(e.at))}</time>
        </li>
      ))}
    </ol>
  );
}
export function AttendancePanel({ teamAllowed }: { teamAllowed: boolean }) {
  const { t } = useLanguage();
  function duration(minutes: number) {
    return formatMessage(t("{0}시간 {1}분"), [
      Math.floor(minutes / 60),
      minutes % 60,
    ]);
  }
  const [team, setTeam] = useState(false),
    [date, setDate] = useState(""),
    [page, setPage] = useState(1);
  const [saving, setSaving] = useState(false),
    [message, setMessage] = useState("");
  const locked = useRef(false),
    retry = useRef<{
      kind: PunchKind;
      previousId: string | null;
      requestId: string;
    } | null>(null);
  const [reviewDate, setReviewDate] = useState<string | null>(null);
  const [calendar, setCalendar] = useState(false);
  const [workTarget, setWorkTarget] = useState<string | null | undefined>(
    undefined,
  );
  const query = date ? "?date=" + encodeURIComponent(date) : "";
  const self = useRemote<MyAttendance>(
    team || workTarget !== undefined ? null : "/api/attendance" + query,
  );
  const group = useRemote<TeamAttendance>(
    team && teamAllowed && workTarget === undefined && !calendar
      ? "/api/attendance/team?page=" +
          page +
          (date ? "&date=" + encodeURIComponent(date) : "")
      : null,
  );
  const reload = team ? group.reload : self.reload;
  const refreshRef = useRef(reload);
  useEffect(() => {
    refreshRef.current = reload;
  }, [reload]);
  useEffect(() => {
    const refresh = () => {
      if (!locked.current && !document.hidden) refreshRef.current();
    };
    const timer = window.setInterval(refresh, 60000);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  function view(next: boolean) {
    setTeam(next);
    setPage(1);
    setMessage("");
  }
  async function punch(kind: PunchKind) {
    const row = self.data;
    if (!row || locked.current || !row.canPunch) return;
    locked.current = true;
    setSaving(true);
    setMessage("");
    const previousId = row.previousId;
    if (retry.current?.kind !== kind || retry.current.previousId !== previousId)
      retry.current = { kind, previousId, requestId: clientUuid() };
    try {
      await postJson<Punch>("/api/attendance", retry.current);
      retry.current = null;
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      self.reload();
      locked.current = false;
      setSaving(false);
    }
  }
  const row = self.data,
    roster = group.data,
    err = team ? group.error : self.error;
  if (calendar && teamAllowed)
    return (
      <WorkCalendarPanel initialDate={date} onBack={() => setCalendar(false)} />
    );
  if (workTarget !== undefined)
    return (
      <DayWorkPanel
        employeeNo={workTarget}
        initialDate={reviewDate ?? date}
        review={reviewDate !== null}
        onBack={() => {
          setReviewDate(null);
          setWorkTarget(undefined);
        }}
      />
    );
  return (
    <section className="attendancePanel" aria-labelledby="attendance-title">
      <header className="attendanceHeader">
        <h2 id="attendance-title">{t("근태")}</h2>
        {teamAllowed && (
          <div role="group" aria-label={t("근태 보기")}>
            <ActionButton aria-pressed={!team} onClick={() => view(false)}>
              {t("내 근태")}
            </ActionButton>
            <ActionButton aria-pressed={team} onClick={() => view(true)}>
              {t("소속 근태")}
            </ActionButton>
          </div>
        )}
      </header>
      <div className="attendanceDate">
        <label>
          {t("조회일")}{" "}
          <input
            type="date"
            value={date || row?.date || roster?.date || ""}
            onChange={(e) => {
              setDate(e.target.value);
              setPage(1);
              setMessage("");
            }}
          />
        </label>{" "}
        <ActionButton
          onClick={() => {
            setDate("");
            setPage(1);
            setMessage("");
            reload();
          }}
        >
          {t("오늘")}
        </ActionButton>
        <small>KST</small>
        {!team && (
          <ActionButton onClick={() => setWorkTarget(null)}>
            {t("근무표와 정산")}
          </ActionButton>
        )}
        {team && teamAllowed && (
          <ActionButton onClick={() => setCalendar(true)}>
            {t("조직 근무 달력")}
          </ActionButton>
        )}
      </div>
      {message && <p role="alert">{t(message)}</p>}
      {err ? (
        <div role="alert">
          {t(err)}{" "}
          <ActionButton onClick={reload}>{t("다시 조회")}</ActionButton>
        </div>
      ) : team && roster ? (
        <section aria-label={t("소속 직원 근태")}>
          <h3>{roster.organization}</h3>
          <table className="attendanceRoster">
            <thead>
              <tr>
                <th>{t("사원")}</th>
                <th>{t("상태")}</th>
                <th>{t("누적 시간")}</th>
                <th>{t("타각 기록")}</th>
              </tr>
            </thead>
            <tbody>
              {roster.rows.map((r) => (
                <tr key={r.employeeNo}>
                  <td>
                    <button
                      type="button"
                      className="attendancePerson"
                      onClick={() => setWorkTarget(r.employeeNo)}
                    >
                      {r.name}
                    </button>
                    <small>{r.employeeNo}</small>
                    {r.pendingDate && (
                      <button
                        className="attendancePerson"
                        type="button"
                        onClick={() => {
                          setReviewDate(r.pendingDate);
                          setWorkTarget(r.employeeNo);
                        }}
                      >
                        {t("정정 대기")}
                      </button>
                    )}
                  </td>
                  <td>
                    {t(
                      r.events.length || r.carriedIn
                        ? states[r.state]
                        : "기록 없음",
                    )}
                  </td>
                  <td>{duration(r.workedMinutes)}</td>
                  <td>
                    {r.events.length ? (
                      <details>
                        <summary>
                          {r.events.length} {t("건")}
                        </summary>
                        <EventList events={r.events} />
                      </details>
                    ) : (
                      t(r.carriedIn ? "전일 이월" : "기록 없음")
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!roster.rows.length && <p>{t("조회된 직원이 없습니다.")}</p>}
          {(roster.hasNext || page > 1) && (
            <div className="attendanceActions">
              <ActionButton
                disabled={page === 1}
                onClick={() => setPage(page - 1)}
              >
                {t("이전")}
              </ActionButton>
              <span>{page}</span>
              <ActionButton
                disabled={!roster.hasNext}
                onClick={() => setPage(page + 1)}
              >
                {t("다음")}
              </ActionButton>
            </div>
          )}
        </section>
      ) : !team && row ? (
        <>
          <div className="attendanceSummary">
            <div>
              <h3>{t(row.isToday ? "오늘 근무시간" : "근무시간")}</h3>
              <strong>{duration(row.workedMinutes)}</strong>
              <p>{t("타각 기준, 기록한 휴게시간 제외")}</p>
            </div>
            <div>
              <b>
                {t(
                  row.events.length || row.carriedIn
                    ? states[row.state]
                    : "기록 없음",
                )}
              </b>
              <div className="attendanceActions">
                {row.canPunch &&
                  nextPunches[row.state].map((kind) => (
                    <ActionButton
                      key={kind}
                      primary={
                        kind !== "BREAK" &&
                        !(kind === "OUT" && row.state === "break")
                      }
                      disabled={saving}
                      onClick={() => void punch(kind)}
                    >
                      {t(actions[kind])}
                    </ActionButton>
                  ))}
              </div>
            </div>
          </div>
          <h3>{t("타각 기록")}</h3>
          {row.carriedIn && <p>{t("전날부터 이어진 구간이 있습니다.")}</p>}
          {row.events.length ? (
            <EventList events={row.events} />
          ) : (
            <p>{t("이 날짜의 타각 기록이 없습니다.")}</p>
          )}
        </>
      ) : (
        <p role="status">{t("근태 기록을 불러오는 중입니다.")}</p>
      )}
    </section>
  );
}
