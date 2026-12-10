"use client";

import { useState, type FormEvent } from "react";
import type { LeaveAccrualMonth } from "@/packages/contracts/leave-accrual";
import type {
  LeaveAccrualReviewCommand,
  LeaveAccrualWorkspace,
} from "@/packages/contracts/leave-accrual-workspace";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { usePurchaseDraft } from "../purchasing/PurchaseNavigation";
import { useMutation } from "../purchasing/Workspace";

export const accrualEndpoint = "/api/leave/accrual";
export type Selection = Pick<
  LeaveAccrualReviewCommand,
  "employeeId" | "policyId" | "kind" | "cycle"
>;
type Preview = NonNullable<LeaveAccrualWorkspace["preview"]>;
type Deemed = NonNullable<LeaveAccrualMonth["deemedEvidence"]>[number];
const dayFields = [
  ["scheduledDays", "소정근로일"],
  ["attendedDays", "출근일"],
  ["deemedDays", "간주 출근일"],
  ["confirmedAbsentDays", "확인 결근일"],
  ["unconfirmedDays", "미확인 일수"],
] as const;
const deemedLabels: Record<Deemed["kind"], string> = {
  WORK_INJURY: "업무상 재해",
  MATERNITY: "출산전후 휴가",
  STATUTORY_CHILDCARE_LEAVE: "육아휴직",
  CHILDCARE_SHORT_WORK: "육아기 근로시간 단축",
  PREGNANCY_SHORT_WORK: "임신기 근로시간 단축",
};
const reviewConditions = {
  NONSTANDARD_CALENDAR: "별도 발생 기준 적용",
  CONTINUITY_UNCERTAIN: "계속근로 여부 미확인",
  SUSPENDED_WORK_OBLIGATION: "근로제공 의무 정지 기간",
  VARIABLE_HOURS: "산정기간 근로시간 변동",
  TRANSITION_RULE: "법령 시행일 경계",
};

export function ReviewForm({
  selection,
  preview,
  saved,
}: {
  selection: Selection;
  preview: Preview;
  saved: () => void;
}) {
  const { t, dateFormat } = useLanguage();
  const mutation = useMutation();
  const [evidence, setEvidence] = useState(false);
  const [schedule, setSchedule] =
    useState<LeaveAccrualReviewCommand["schedule"]["kind"]>("UNKNOWN");
  const [manual, setManual] = useState("");
  const [deemed, setDeemed] = useState<Record<string, number[]>>({});
  const [draft, setDraft] = useState("");
  usePurchaseDraft({
    dirty: Boolean(draft),
    busy: mutation.busy,
    recovery: draft,
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) || "");
    const hours =
      schedule === "FULL_TIME"
        ? {
            kind: schedule,
            standardDailyMinutes: Number(text("standardDailyMinutes")),
          }
        : schedule === "PART_TIME"
          ? {
              kind: schedule,
              scheduledMinutes4Weeks: Number(text("scheduledMinutes4Weeks")),
              referenceMinutes4Weeks: Number(text("referenceMinutes4Weeks")),
            }
          : { kind: schedule };
    const reviewed = {
      ...selection,
      version: preview.version,
      eligibility: text("eligibility"),
      employmentEvidence: text("employmentEvidence"),
      schedule: hours,
      ...(evidence && {
        attendance: {
          reference: text("attendanceReference"),
          months: preview.months.map(({ periodStart, periodEnd }) => ({
            periodStart,
            periodEnd,
            ...Object.fromEntries(
              dayFields.map(([key]) => [
                key,
                Number(text(periodStart + "/" + key)),
              ]),
            ),
            deemedEvidence: (deemed[periodStart] ?? []).map((index) => {
              const key = periodStart + "/deemed/" + index;
              return {
                kind: text(key + "/kind"),
                days: Number(text(key + "/days")),
                reference: text(key + "/reference"),
                ...(text(key + "/startedOn") && {
                  startedOn: text(key + "/startedOn"),
                }),
              };
            }),
          })),
        },
      }),
      manualDecision: manual,
      reviewConditions: fields.getAll("reviewConditions").map(String),
      manualMatches:
        manual === "MATCHED"
          ? preview.manualGrants.flatMap((grant) => {
              const minutes = Number(text("grant/" + grant.grantId));
              return minutes > 0 ? [{ grantId: grant.grantId, minutes }] : [];
            })
          : [],
      note: text("note"),
    };
    void mutation.run(async () => {
      await mutation.send(accrualEndpoint + "/review", reviewed);
      setDraft("");
      saved();
    });
  }
  return (
    <section className="inboxPanel" aria-label={t("연차 발생 검토")}>
      <h2>{t("연차 발생 검토")}</h2>
      <form
        className="accrualForm"
        onSubmit={submit}
        onChange={(event) =>
          setDraft(
            Array.from(new FormData(event.currentTarget).values())
              .filter(Boolean)
              .join(" / "),
          )
        }
      >
        <fieldset disabled={mutation.busy}>
          <legend>{t("적용 조건과 근로시간")}</legend>
          <div className="accrualFields">
            <label className="workField">
              {t("연차 적용 여부")}
              <select
                name="eligibility"
                aria-label={t("연차 적용 여부")}
                defaultValue="UNKNOWN"
                required
              >
                <option value="UNKNOWN">{t("미확인")}</option>
                <option value="APPLICABLE">{t("적용 대상")}</option>
                <option value="EXCLUDED">{t("적용 제외")}</option>
              </select>
            </label>
            <TextField
              label="재직 및 적용 증빙"
              name="employmentEvidence"
              maxLength={500}
              required
            />
            <label className="workField">
              {t("근로시간 구분")}
              <select
                aria-label={t("근로시간 구분")}
                value={schedule}
                onChange={(event) =>
                  setSchedule(event.target.value as typeof schedule)
                }
              >
                <option value="UNKNOWN">{t("미확인")}</option>
                <option value="FULL_TIME">{t("통상 근로")}</option>
                <option value="PART_TIME">{t("단시간 근로")}</option>
              </select>
            </label>
            {schedule === "FULL_TIME" && (
              <TextField
                label="1일 소정근로시간(분)"
                name="standardDailyMinutes"
                type="number"
                min={1}
                max={480}
                required
              />
            )}
            {schedule === "PART_TIME" && (
              <>
                <TextField
                  label="단시간 근로자 4주 소정근로시간(분)"
                  name="scheduledMinutes4Weeks"
                  type="number"
                  min={1}
                  max={40320}
                  required
                />
                <TextField
                  label="비교 근로자 4주 소정근로시간(분)"
                  name="referenceMinutes4Weeks"
                  type="number"
                  min={1}
                  max={40320}
                  required
                />
              </>
            )}
          </div>
          <details className="accrualMonth">
            <summary>{t("추가 검토가 필요한 조건")}</summary>
            {Object.entries(reviewConditions).map(([value, label]) => (
              <label className="accrualCheck" key={value}>
                <input type="checkbox" name="reviewConditions" value={value} />{" "}
                {t(label)}
              </label>
            ))}
          </details>
        </fieldset>
        {preview.requiresHrAttendance && preview.months.length > 0 && (
          <fieldset disabled={mutation.busy}>
            <legend>{t("출근 증빙 확인")}</legend>
            <p>
              {t("마감 기록에서 확인되지 않은 기간의 출근 근거를 확인하세요.")}
            </p>
            <label className="accrualCheck">
              <input
                type="checkbox"
                checked={evidence}
                onChange={(event) => {
                  setEvidence(event.target.checked);
                  setDraft(t("출근 증빙 확인"));
                }}
              />{" "}
              {t("확인한 출근 증빙 입력")}
            </label>
            {evidence && (
              <>
                <TextField
                  label="출근 증빙 출처"
                  name="attendanceReference"
                  maxLength={500}
                  required
                />
                {preview.months.map((month) => (
                  <fieldset className="accrualMonth" key={month.periodStart}>
                    <legend>
                      {month.periodStart} ~ {month.periodEnd}
                    </legend>
                    <div className="accrualFields">
                      {dayFields.map(([key, label]) => (
                        <TextField
                          label={label}
                          name={month.periodStart + "/" + key}
                          key={key}
                          type="number"
                          min={0}
                          max={31}
                          defaultValue={month[key]}
                          required
                        />
                      ))}
                    </div>
                    {(deemed[month.periodStart] ?? []).map((index) => {
                      const key = month.periodStart + "/deemed/" + index;
                      return (
                        <div className="accrualFields accrualMonth" key={key}>
                          <label className="workField">
                            {t("간주 출근 유형")}
                            <select
                              name={key + "/kind"}
                              aria-label={t("간주 출근 유형")}
                              defaultValue=""
                              required
                            >
                              <option disabled value="">
                                {t("선택")}
                              </option>
                              {Object.entries(deemedLabels).map(
                                ([value, label]) => (
                                  <option key={value} value={value}>
                                    {t(label)}
                                  </option>
                                ),
                              )}
                            </select>
                          </label>
                          <TextField
                            label="해당 일수"
                            type="number"
                            name={key + "/days"}
                            min={1}
                            max={31}
                            required
                          />
                          <TextField
                            label="간주 출근 근거"
                            name={key + "/reference"}
                            maxLength={160}
                            required
                          />
                          <TextField
                            label="사유 시작일"
                            name={key + "/startedOn"}
                            type="date"
                          />
                          <ActionButton
                            onClick={() =>
                              setDeemed((previous) => ({
                                ...previous,
                                [month.periodStart]: previous[
                                  month.periodStart
                                ].filter((entry) => entry !== index),
                              }))
                            }
                          >
                            {t("제외")}
                          </ActionButton>
                        </div>
                      );
                    })}
                    <ActionButton
                      onClick={() =>
                        setDeemed((previous) => {
                          const values = previous[month.periodStart] ?? [];
                          return {
                            ...previous,
                            [month.periodStart]: [
                              ...values,
                              (values.at(-1) ?? 0) + 1,
                            ],
                          };
                        })
                      }
                    >
                      {t("간주 출근 근거 추가")}
                    </ActionButton>
                  </fieldset>
                ))}
              </>
            )}
          </fieldset>
        )}
        <fieldset disabled={mutation.busy}>
          <legend>{t("기존 부여분 대사")}</legend>
          <div className="accrualFields">
            <label className="workField">
              {t("기존 부여분 확인")}
              <select
                aria-label={t("기존 부여분 확인")}
                value={manual}
                onChange={(event) => setManual(event.target.value)}
                required
              >
                <option value="" disabled>
                  {t("선택")}
                </option>
                <option value="NO_OVERLAP">
                  {t("같은 발생 구간의 기존 부여 없음")}
                </option>
                {preview.manualGrants.length > 0 && (
                  <option value="MATCHED">
                    {t("같은 발생 구간의 기존 부여 대사")}
                  </option>
                )}
              </select>
            </label>
            <TextField label="검토 메모" name="note" maxLength={500} required />
          </div>
          {preview.manualGrants.length > 0 && (
            <div
              className="accrualScroll"
              role="region"
              aria-label={t("기존 부여분")}
              tabIndex={0}
            >
              <table className="accrualTable">
                <thead>
                  <tr>
                    <th scope="col">{t("기준")}</th>
                    <th scope="col">{t("기존 부여(분)")}</th>
                    <th scope="col">{t("미대사(분)")}</th>
                    <th scope="col">{t("수동 권리 가용(분)")}</th>
                    <th scope="col">{t("수동 권리 예약(분)")}</th>
                    {manual === "MATCHED" && (
                      <th scope="col">{t("대사 시간(분)")}</th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {preview.manualGrants.map((grant) => (
                    <tr key={grant.grantId}>
                      <th scope="row">
                        {grant.policyYear} / {grant.policyCode} /{" "}
                        {dateFormat.format(new Date(grant.grantedAt))}
                      </th>
                      <td>{grant.minutes}</td>
                      <td>{grant.unmatchedMinutes}</td>
                      <td>{grant.legacyAvailable}</td>
                      <td>{grant.legacyPending}</td>
                      {manual === "MATCHED" && (
                        <td>
                          <input
                            aria-label={
                              t("대사 시간(분)") +
                              " / " +
                              grant.policyYear +
                              " " +
                              grant.policyCode +
                              " / " +
                              grant.grantId.slice(0, 8)
                            }
                            name={"grant/" + grant.grantId}
                            type="number"
                            min={0}
                            max={grant.unmatchedMinutes}
                          />
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </fieldset>
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        <div>
          <ActionButton type="submit" primary pending={mutation.busy}>
            {t("검토 저장 및 재계산")}
          </ActionButton>
        </div>
      </form>
    </section>
  );
}
