"use client";

import { useRef, useState, type FormEvent } from "react";
import type {
  WorkCalendar,
  WorkCalendarDay,
  WorkCalendarKind,
} from "@/packages/contracts/day-work";
import { monthEnd } from "@/packages/core/day-work";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { postJson, useRemote } from "../approvals/client";
import { clientUuid } from "../clientUuid";
import { NationalHolidayPanel } from "./NationalHolidayPanel";
import "./day-work.css";

const url = "/api/attendance/calendar";
export const calendarLabels: Record<WorkCalendarKind, string> = {
  HOLIDAY: "조직 휴무일",
  WORKDAY: "대체 근무일",
};
const seoulDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" });

export function WorkCalendarPanel({
  initialDate,
  onBack,
}: {
  initialDate: string;
  onBack: () => void;
}) {
  const { t } = useLanguage();
  const [orgId, setOrgId] = useState("");
  const [month, setMonth] = useState(() =>
    (initialDate || seoulDate.format(new Date())).slice(0, 7),
  );
  const [selected, setSelected] = useState<WorkCalendarDay | null>(null);
  const [formKey, setFormKey] = useState(0);
  const [state, setState] = useState({ busy: false, error: "", notice: "" });
  const [national, setNational] = useState(false);
  const running = useRef(false);
  const retry = useRef({ payload: "", requestId: "" });
  const result = useRemote<WorkCalendar>(
    url + "?month=" + month + (orgId ? "&orgId=" + orgId : ""),
  );
  const data = result.data;

  function select(day: WorkCalendarDay | null) {
    setSelected(day);
    setFormKey((current) => current + 1);
    setState({ busy: false, error: "", notice: "" });
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data?.orgId || running.current) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    const payload = {
      ...fields,
      orgId: data.orgId,
      date: selected?.date ?? fields.date,
      rowVersion: selected?.rowVersion,
    };
    const hash = JSON.stringify(payload);
    if (retry.current.payload !== hash)
      retry.current = { payload: hash, requestId: clientUuid() };
    running.current = true;
    setState({ busy: true, error: "", notice: "" });
    try {
      await postJson(url, { ...payload, requestId: retry.current.requestId });
      retry.current = { payload: "", requestId: "" };
      select(null);
      setState({
        busy: false,
        error: "",
        notice: "조직 근무 달력을 저장했습니다.",
      });
      result.reload();
    } catch (error) {
      setState({ busy: false, notice: "", error: (error as Error).message });
    } finally {
      running.current = false;
    }
  }

  return (
    <section className="dayWork" aria-label={t("조직 근무 달력")}>
      <header className="attendanceHeader">
        <h2>{t("조직 근무 달력")}</h2>
        <ActionButton onClick={onBack} disabled={state.busy}>
          {t("소속 근태로")}
        </ActionButton>
      </header>
      <div className="dayWorkControls">
        {data && (
          <label>
            {t("조직")}{" "}
            <select
              value={data.orgId ?? ""}
              disabled={state.busy}
              onChange={(event) => {
                setOrgId(event.target.value);
                select(null);
              }}
            >
              {data.organizations.map((org) => (
                <option key={org.id} value={org.id}>
                  {org.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          {t("조회 월")}{" "}
          <input
            type="month"
            value={month}
            disabled={state.busy}
            onChange={(event) => {
              if (event.target.value) {
                setMonth(event.target.value);
                select(null);
              }
            }}
          />
        </label>
        <ActionButton
          disabled={state.busy}
          onClick={() => {
            select(null);
            result.reload();
          }}
        >
          {t("다시 조회")}
        </ActionButton>
        {data?.orgId && (
          <ActionButton
            disabled={state.busy}
            aria-expanded={national}
            onClick={() => setNational((open) => !open)}
          >
            {t("국가 공휴일 반영")}
          </ActionButton>
        )}
      </div>
      {national && data?.orgId && (
        <NationalHolidayPanel
          initialYear={Number(month.slice(0, 4))}
          initialOrgId={data.orgId}
          onApplied={() => result.reload()}
        />
      )}
      {state.notice && <p role="status">{t(state.notice)}</p>}
      {(state.error || result.error) && (
        <p role="alert">{t(state.error || result.error || "")}</p>
      )}
      {!data && !result.error && <p role="status">{t("불러오는 중입니다.")}</p>}
      {data && (
        <>
          {data.closed && (
            <p>{t("이미 마감한 근태가 있는 월의 달력은 바꿀 수 없습니다.")}</p>
          )}
          {!data.closed && data.orgId && (
            <form
              key={formKey}
              className="dayWorkForm"
              onSubmit={(event) => void save(event)}
            >
              <h3>{t(selected ? "달력 항목 수정" : "달력 항목 등록")}</h3>
              <fieldset disabled={state.busy}>
                <div className="dayWorkFields">
                  <TextField
                    label="적용일"
                    name="date"
                    type="date"
                    required
                    defaultValue={selected?.date ?? month + "-01"}
                    min={month + "-01"}
                    max={monthEnd(month + "-01")}
                    readOnly={Boolean(selected)}
                  />
                  <label>
                    {t("구분")}
                    <select
                      name="kind"
                      defaultValue={selected?.kind ?? "HOLIDAY"}
                    >
                      <option value="HOLIDAY">
                        {t(calendarLabels.HOLIDAY)}
                      </option>
                      <option value="WORKDAY">
                        {t(calendarLabels.WORKDAY)}
                      </option>
                    </select>
                  </label>
                  <TextField
                    label="표시 이름"
                    name="name"
                    required
                    maxLength={120}
                    defaultValue={selected?.name}
                  />
                </div>
                <div className="dayWorkFields">
                  <ActionButton type="submit" primary pending={state.busy}>
                    {t("저장")}
                  </ActionButton>
                  {selected && (
                    <ActionButton onClick={() => select(null)}>
                      {t("취소")}
                    </ActionButton>
                  )}
                </div>
              </fieldset>
              <p>
                {t(
                  "개인 근무표의 지정 휴무일을 먼저 적용합니다. 대체 근무일은 배정된 근무표의 시각과 휴게를 사용합니다.",
                )}
              </p>
            </form>
          )}
          {!data.days.length ? (
            <p>{t("등록된 달력 항목이 없습니다.")}</p>
          ) : (
            <ul>
              {data.days.map((day) => (
                <li key={day.id}>
                  {day.date} / {t(calendarLabels[day.kind])} / {day.name}{" "}
                  {!data.closed && (
                    <ActionButton
                      size="compact"
                      disabled={state.busy}
                      onClick={() => select(day)}
                      aria-label={day.date + " " + t("달력 항목 수정")}
                    >
                      {t("수정")}
                    </ActionButton>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
