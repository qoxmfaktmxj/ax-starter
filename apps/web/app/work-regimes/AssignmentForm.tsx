"use client";

import { useRef, useState, type FormEvent } from "react";
import {
  workRegimeAssignment,
  type WorkRegimeAssignment,
} from "@/packages/contracts/work-regimes";
import { shiftDay } from "@/packages/core/day-work";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import {
  usePurchaseDraft,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import { useMutation } from "../purchasing/Workspace";

export const assignmentLabels: Record<WorkRegimeAssignment["kind"], string> = {
  SELECTIVE_STANDARD: "선택근로",
  SELECTIVE_RND: "연구개발 선택근로",
  FLEXIBLE_2_WEEK: "2주 이내 탄력근로",
  FLEXIBLE_3_MONTH: "3개월 이내 탄력근로",
  FLEXIBLE_6_MONTH: "3개월 초과 탄력근로",
};
const weekdays = ["월", "화", "수", "목", "금", "토", "일"];
const assignmentUrl = "/api/attendance/regimes";
type DayPlan = WorkRegimeAssignment["days"][number];
type DayField = "start" | "end" | "breakStart" | "breakEnd" | "notifiedOn";

export function AssignmentForm({
  employeeNo,
  onClose,
  saved,
}: {
  employeeNo: string;
  onClose: () => void;
  saved: (date: string) => void;
}) {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const mutation = useMutation();
  const form = useRef<HTMLFormElement>(null);
  const [kind, setKind] =
    useState<WorkRegimeAssignment["kind"]>("SELECTIVE_STANDARD");
  const [dates, setDates] = useState<DayPlan[]>([]);
  const [month, setMonth] = useState("");
  const [dirty, setDirty] = useState(false);
  const [recovery, setRecovery] = useState("");
  const [error, setError] = useState("");
  usePurchaseDraft({ dirty, busy: mutation.busy, recovery });
  const selective = kind === "SELECTIVE_STANDARD" || kind === "SELECTIVE_RND";
  const longFlexible = kind === "FLEXIBLE_6_MONTH";
  const months = [...new Set(dates.map((day) => day.date.slice(0, 7)))];
  const planMonth = months.includes(month) ? month : (months[0] ?? "");

  function addPlan() {
    if (!form.current) return;
    const fields = new FormData(form.current);
    const from = String(fields.get("from") || "");
    const to = String(fields.get("to") || "");
    const start = String(fields.get("planStart") || "");
    const end = String(fields.get("planEnd") || "");
    const breakStart = String(fields.get("planBreakStart") || "") || undefined;
    const breakEnd = String(fields.get("planBreakEnd") || "") || undefined;
    const notifiedOn = longFlexible
      ? String(fields.get("planNotice") || "") || undefined
      : undefined;
    const selected = new Set(fields.getAll("weekday").map(Number));
    const days = (Date.parse(to) - Date.parse(from)) / 86400000;
    if (
      !(days >= 0 && days <= 184) ||
      !start ||
      !end ||
      !selected.size ||
      (breakStart && !breakEnd) ||
      (breakEnd && !breakStart) ||
      (longFlexible && !notifiedOn)
    ) {
      setError("정산기간, 요일, 시각과 필요한 통보일을 입력하세요.");
      return;
    }
    if (
      start >= end ||
      (breakStart &&
        breakEnd &&
        (breakStart < start || breakStart >= breakEnd || breakEnd > end))
    ) {
      setError("출퇴근과 휴게 시각의 순서를 확인하세요.");
      return;
    }
    const byDate = new Map(dates.map((day) => [day.date, day]));
    for (let date = from; date <= to; date = shiftDay(date, 1)) {
      const weekday = new Date(date + "T00:00:00Z").getUTCDay() || 7;
      if (selected.has(weekday))
        byDate.set(date, {
          date,
          start,
          end,
          breakStart,
          breakEnd,
          notifiedOn,
        });
    }
    setDates([...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)));
    setError("");
    setDirty(true);
  }
  function edit(date: string, field: DayField, value: string) {
    setDates((current) =>
      current.map((day) =>
        day.date === date ? { ...day, [field]: value || undefined } : day,
      ),
    );
    setDirty(true);
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const read = (name: string) => String(fields.get(name) || "");
    const window = (name: string) => {
      const start = read(name + "Start");
      const end = read(name + "End");
      return start || end ? { start, end } : undefined;
    };
    const assignment = workRegimeAssignment.safeParse({
      kind,
      from: read("from"),
      to: read("to"),
      agreementRef: read("agreementRef") || undefined,
      agreementDate: read("agreementDate") || undefined,
      workRulesRef: read("workRulesRef") || undefined,
      wageProtectionRef: read("wageProtectionRef") || undefined,
      wageProtectionMethod: read("wageProtectionMethod") || undefined,
      eligibilityConfirmed: fields.has("eligibilityConfirmed"),
      agreedTotalMinutes: selective
        ? Number(read("agreedTotalMinutes"))
        : undefined,
      standardDayMinutes: selective
        ? Number(read("standardDayMinutes"))
        : undefined,
      coreWindow: selective ? window("core") : undefined,
      flexWindow: selective ? window("flex") : undefined,
      days: dates.map((day) => ({
        ...day,
        notifiedOn: longFlexible ? day.notifiedOn : undefined,
      })),
    });
    if (!assignment.success) {
      setError(
        dates.length
          ? "근로시간제 배정 값을 확인하세요."
          : "날짜별 근무계획을 한 건 이상 추가하세요.",
      );
      return;
    }
    setError("");
    void mutation.run(async () => {
      await mutation.send(assignmentUrl, {
        employeeNo,
        assignment: assignment.data,
      });
      setDirty(false);
      saved(assignment.data.from);
    });
  }
  return (
    <section className="inboxPanel" aria-label={t("근로시간제 배정")}>
      <h2>{t("근로시간제 배정")}</h2>
      <form
        ref={form}
        className="regimeForm"
        onSubmit={submit}
        onChange={(event) => {
          setDirty(true);
          setRecovery(
            Array.from(new FormData(event.currentTarget).values())
              .filter(Boolean)
              .join(" / "),
          );
        }}
      >
        <fieldset disabled={mutation.busy}>
          <legend>{t("적용 기간과 근거")}</legend>
          <div className="regimeFields">
            <label className="workField">
              {t("근로시간제 유형")}
              <select
                aria-label={t("근로시간제 유형")}
                value={kind}
                onChange={(event) =>
                  setKind(event.target.value as WorkRegimeAssignment["kind"])
                }
              >
                {Object.entries(assignmentLabels).map(([key, value]) => (
                  <option key={key} value={key}>
                    {t(value)}
                  </option>
                ))}
              </select>
            </label>
            <TextField label="시작일" name="from" type="date" required />
            <TextField label="종료일" name="to" type="date" required />
            {(selective || kind === "FLEXIBLE_2_WEEK") && (
              <TextField
                label="취업규칙 근거"
                name="workRulesRef"
                required
                maxLength={160}
              />
            )}
            {kind !== "FLEXIBLE_2_WEEK" && (
              <>
                <TextField
                  label="근로자대표 합의 근거"
                  name="agreementRef"
                  required
                  maxLength={160}
                />
                <TextField
                  label="합의일"
                  name="agreementDate"
                  type="date"
                  required
                />
              </>
            )}
            {!selective && (
              <TextField
                label="임금보전 근거"
                name="wageProtectionRef"
                required
                maxLength={160}
              />
            )}
            {longFlexible && (
              <label className="workField">
                {t("임금보전 방식")}
                <select name="wageProtectionMethod" defaultValue="" required>
                  <option value="" disabled>
                    {t("선택")}
                  </option>
                  <option value="FILED">{t("임금보전방안 신고")}</option>
                  <option value="REPRESENTATIVE_AGREEMENT">
                    {t("근로자대표 서면 합의")}
                  </option>
                </select>
              </label>
            )}
          </div>
          <label className="regimeCheck">
            <input type="checkbox" name="eligibilityConfirmed" required />{" "}
            {t("대상 사원의 적용 요건을 확인했습니다.")}
          </label>
        </fieldset>
        {selective && (
          <fieldset disabled={mutation.busy}>
            <legend>{t("선택근로 기준")}</legend>
            <div className="regimeFields">
              <TextField
                label="합의 기간 총 근로시간(분)"
                name="agreedTotalMinutes"
                type="number"
                min={1}
                step={1}
                required
              />
              <TextField
                label="표준 1일 근로시간(분)"
                name="standardDayMinutes"
                type="number"
                min={1}
                step={1}
                required
              />
              <TextField label="의무시간 시작" name="coreStart" type="time" />
              <TextField label="의무시간 종료" name="coreEnd" type="time" />
              <TextField
                label="선택 가능시간 시작"
                name="flexStart"
                type="time"
              />
              <TextField
                label="선택 가능시간 종료"
                name="flexEnd"
                type="time"
              />
            </div>
          </fieldset>
        )}
        <fieldset disabled={mutation.busy}>
          <legend>{t("날짜별 근무계획")}</legend>
          <p>
            {t(
              "선택한 요일의 계획을 적용 기간에 추가합니다. 개별 날짜의 시각을 변경하거나 제외할 수 있습니다.",
            )}
          </p>
          <div
            className="regimeWeekdays"
            role="group"
            aria-label={t("계획 요일")}
          >
            {weekdays.map((day, index) => (
              <label key={day}>
                <input type="checkbox" name="weekday" value={index + 1} />{" "}
                {t(day)}
              </label>
            ))}
          </div>
          <div className="regimeFields">
            <TextField label="반복 근무 시작" name="planStart" type="time" />
            <TextField label="반복 근무 종료" name="planEnd" type="time" />
            <TextField
              label="반복 휴게 시작"
              name="planBreakStart"
              type="time"
            />
            <TextField label="반복 휴게 종료" name="planBreakEnd" type="time" />
            {longFlexible && (
              <TextField
                label="근무계획 통보일"
                name="planNotice"
                type="date"
              />
            )}
          </div>
          <ActionButton onClick={addPlan}>{t("반복 계획 적용")}</ActionButton>
          {dates.length > 0 && (
            <>
              <label className="workField regimeMonth">
                {t("계획 조회 월")}
                <select
                  aria-label={t("계획 조회 월")}
                  value={planMonth}
                  onChange={(event) => setMonth(event.target.value)}
                >
                  {months.map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </select>
              </label>
              <div
                className="regimeTableScroll"
                tabIndex={0}
                role="region"
                aria-label={t("날짜별 근무계획")}
              >
                <table className="regimeTable">
                  <thead>
                    <tr>
                      {[
                        "근무일",
                        "시작 시각",
                        "종료 시각",
                        "휴게 시작",
                        "휴게 종료",
                        ...(longFlexible ? ["통보일"] : []),
                        "작업",
                      ].map((name) => (
                        <th scope="col" key={name}>
                          {t(name)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {dates
                      .filter((day) => day.date.startsWith(planMonth))
                      .map((day) => (
                        <tr key={day.date}>
                          <th scope="row">{day.date}</th>
                          {(
                            [
                              ["start", "시작 시각"],
                              ["end", "종료 시각"],
                              ["breakStart", "휴게 시작"],
                              ["breakEnd", "휴게 종료"],
                            ] as const
                          ).map(([field, label]) => (
                            <td key={field}>
                              <input
                                aria-label={day.date + " " + t(label)}
                                type="time"
                                value={day[field] ?? ""}
                                onChange={(event) =>
                                  edit(day.date, field, event.target.value)
                                }
                              />
                            </td>
                          ))}
                          {longFlexible && (
                            <td>
                              <input
                                type="date"
                                aria-label={day.date + " " + t("통보일")}
                                value={day.notifiedOn ?? ""}
                                onChange={(event) =>
                                  edit(
                                    day.date,
                                    "notifiedOn",
                                    event.target.value,
                                  )
                                }
                              />
                            </td>
                          )}
                          <td>
                            <ActionButton
                              aria-label={day.date + " " + t("계획 제외")}
                              onClick={() => {
                                setDates((current) =>
                                  current.filter(
                                    (row) => row.date !== day.date,
                                  ),
                                );
                                setDirty(true);
                              }}
                            >
                              {t("제외")}
                            </ActionButton>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </fieldset>
        {(error || mutation.error) && (
          <p role="alert" className="inboxError">
            {t(error || mutation.error)}
          </p>
        )}
        <div className="inboxActions">
          <ActionButton
            disabled={mutation.busy}
            onClick={() => navigate(onClose)}
          >
            {t("취소")}
          </ActionButton>
          <ActionButton type="submit" primary pending={mutation.busy}>
            {t("배정 저장")}
          </ActionButton>
        </div>
      </form>
    </section>
  );
}
