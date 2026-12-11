"use client";

import { useState, type FormEvent } from "react";
import type {
  SeveranceWorkspace,
  SeveranceDraftEvidence,
} from "@/packages/contracts/severance-workspace";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import { clientUuid } from "../clientUuid";
import { usePurchaseDraft } from "../purchasing/PurchaseNavigation";
import { useMutation } from "../purchasing/Workspace";

export const severanceUrl = "/api/severance";
export type Detail = NonNullable<SeveranceWorkspace["detail"]>;
export const plans = {
  STATUTORY: "일반 퇴직금",
  DB: "확정급여형",
  DC: "확정기여형",
  UNKNOWN: "미확인",
};
export const exclusions = {
  PROBATION: "수습 기간",
  EMPLOYER_SHUTDOWN: "사용자 귀책 휴업",
  MATERNITY: "출산전후 휴가",
  WORK_INJURY: "업무상 재해 요양",
  STATUTORY_CHILDCARE_LEAVE: "육아휴직",
  LABOR_DISPUTE: "쟁의행위 기간",
  UNPAID_PUBLIC_DUTY: "무급 의무이행",
  APPROVED_NONWORK_LEAVE: "승인된 업무 외 휴업",
  CHILDCARE_SHORT_WORK: "육아기 근로시간 단축",
  FAMILY_CARE: "가족돌봄 휴직/휴가",
};
export const additions = [
  ["bonus", "상여금"],
  ["annualLeaveAllowance", "퇴직 전 지급사유가 확정된 연차수당"],
  ["ordinaryDailyWage", "일 통상임금"],
] as const;
const moneyPattern = "0|[1-9][0-9]{0,15}";
type Wage = SeveranceDraftEvidence["wagePeriods"][number];
type Exclusion = SeveranceDraftEvidence["excludedPeriods"][number];
type ServiceExclusion = NonNullable<
  SeveranceDraftEvidence["serviceExclusions"]
>[number];
export const serviceReasons: Record<ServiceExclusion["reason"], string> = {
  AGREED_PERSONAL_LEAVE: "개인 사정 약정 휴직",
  BELOW_15_HOURS: "확인된 주 15시간 미만 구간",
};
export const serviceBases: Record<ServiceExclusion["basis"], string> = {
  COLLECTIVE_AGREEMENT: "단체협약",
  WORK_RULES: "취업규칙",
  RETIREMENT_BENEFIT_ACT_ARTICLE_4: "퇴직급여법 적용 근거",
};

export function EvidenceForm({
  detail,
  range,
  saved,
}: {
  detail: Detail;
  range: NonNullable<Detail["window"]>;
  saved: () => void;
}) {
  const { t } = useLanguage();
  const prior = detail.draft?.evidence;
  const mutation = useMutation();
  const [wages, setWages] = useState<
    Array<{ key: string; source: Wage["source"]; previous?: Wage }>
  >(() =>
    prior?.wagePeriods.length
      ? prior.wagePeriods.map((previous) => ({
          key: clientUuid(),
          source: previous.source,
          previous,
        }))
      : [{ key: clientUuid(), source: "DIRECT" }],
  );
  const [excluded, setExcluded] = useState<
    Array<{ key: string; previous?: Exclusion }>
  >(
    () =>
      prior?.excludedPeriods.map((previous) => ({
        key: clientUuid(),
        previous,
      })) ?? [],
  );
  const [serviceExcluded, setServiceExcluded] = useState<
    Array<{
      key: string;
      reason: ServiceExclusion["reason"];
      previous?: ServiceExclusion;
    }>
  >(
    () =>
      prior?.serviceExclusions?.map((previous) => ({
        key: clientUuid(),
        reason: previous.reason,
        previous,
      })) ?? [],
  );
  const [recovery, setRecovery] = useState("");
  usePurchaseDraft({ dirty: Boolean(recovery), busy: mutation.busy, recovery });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const read = (name: string) => String(form.get(name) ?? "").trim();
    const amount = (key: string) => {
      const amount = read(key + "/amount");
      const evidenceRef = read(key + "/evidenceRef");
      return amount || evidenceRef ? { amount, evidenceRef } : null;
    };
    const period = (key: string) => ({
      from: read(key + "/from"),
      to: read(key + "/to"),
      amount: read(key + "/amount"),
      evidenceRef: read(key + "/evidenceRef"),
    });
    const evidence = {
      plan: read("plan"),
      continuityConfirmed: form.has("continuityConfirmed"),
      ...(read("serviceEvidenceRef") && {
        serviceEvidenceRef: read("serviceEvidenceRef"),
      }),
      scheduledMinutes4Weeks: read("scheduledMinutes4Weeks")
        ? Number(read("scheduledMinutes4Weeks"))
        : null,
      stableWorkingHours: form.has("stableWorkingHours"),
      wagePeriods: wages.map(({ key, source }) =>
        source === "PAYROLL"
          ? {
              ...period(key),
              source,
              payrollRunId: read(key + "/payrollRunId"),
              ...(amount(key + "/unpaid") && {
                unpaidWage: amount(key + "/unpaid"),
              }),
            }
          : { ...period(key), source },
      ),
      excludedPeriods: excluded.map(({ key }) => ({
        ...period(key),
        reason: read(key + "/reason"),
      })),
      ...(serviceExcluded.length > 0 && {
        serviceExclusions: serviceExcluded.map(({ key, reason }) => ({
          reason,
          from: read(key + "/from"),
          to: read(key + "/to"),
          evidenceRef: read(key + "/evidenceRef"),
          protectedPeriodExcluded: !form.has(key + "/protectedChecked"),
          ...(reason === "AGREED_PERSONAL_LEAVE"
            ? {
                basis: read(key + "/basis"),
              }
            : {
                basis: "RETIREMENT_BENEFIT_ACT_ARTICLE_4",
                scheduledMinutes4Weeks: Number(read(key + "/hours")),
              }),
        })),
      }),
      bonus: amount("bonus"),
      annualLeaveAllowance: amount("annualLeaveAllowance"),
      ordinaryDailyWage: amount("ordinaryDailyWage"),
    };
    void mutation.run(async () => {
      await mutation.send(severanceUrl, {
        action: "calculate",
        caseId: detail.caseId,
        rowVersion: detail.draft?.rowVersion ?? null,
        evidence,
      });
      setRecovery("");
      saved();
    });
  }
  function periodFields(key: string, previous?: Wage | Exclusion) {
    return (
      <>
        <TextField
          label="귀속 시작일"
          name={key + "/from"}
          type="date"
          min={range.periodStart}
          max={range.periodEnd}
          defaultValue={previous?.from}
          required
        />
        <TextField
          label="귀속 종료일"
          name={key + "/to"}
          type="date"
          min={range.periodStart}
          max={range.periodEnd}
          defaultValue={previous?.to}
          required
        />
        <TextField
          label="금액(원)"
          name={key + "/amount"}
          inputMode="numeric"
          pattern={moneyPattern}
          maxLength={16}
          defaultValue={previous?.amount}
          required
        />
        <TextField
          label="증빙 문서"
          name={key + "/evidenceRef"}
          maxLength={160}
          defaultValue={previous?.evidenceRef}
          required
        />
      </>
    );
  }
  return (
    <section className="inboxPanel" aria-label={t("퇴직금 산정 근거")}>
      <h2>{t("퇴직금 산정 근거")}</h2>
      <form
        className="severanceForm"
        onSubmit={submit}
        onChange={(event) =>
          setRecovery(
            Array.from(new FormData(event.currentTarget).values())
              .filter(Boolean)
              .join(" / "),
          )
        }
      >
        <fieldset disabled={mutation.busy}>
          <legend>{t("제도와 근속 확인")}</legend>
          <div className="severanceFields">
            <label className="workField">
              {t("퇴직급여 제도")}
              <select
                name="plan"
                aria-label={t("퇴직급여 제도")}
                defaultValue={prior?.plan ?? "UNKNOWN"}
              >
                {Object.entries(plans).map(([id, name]) => (
                  <option key={id} value={id}>
                    {t(name)}
                  </option>
                ))}
              </select>
            </label>
            <TextField
              label="계속근로 확인 근거"
              name="serviceEvidenceRef"
              maxLength={160}
              defaultValue={prior?.serviceEvidenceRef ?? undefined}
            />
            <TextField
              label="4주 소정근로시간(분)"
              name="scheduledMinutes4Weeks"
              type="number"
              min={0}
              max={40320}
              defaultValue={prior?.scheduledMinutes4Weeks ?? undefined}
            />
          </div>
          <label className="severanceCheck">
            <input
              type="checkbox"
              name="continuityConfirmed"
              defaultChecked={prior?.continuityConfirmed}
            />{" "}
            {t("계속근로 여부를 확인했습니다.")}
          </label>
          <label className="severanceCheck">
            <input
              type="checkbox"
              name="stableWorkingHours"
              defaultChecked={prior?.stableWorkingHours}
            />{" "}
            {t("산정 기간의 약정 근로시간을 확인했습니다.")}
          </label>
        </fieldset>
        <fieldset disabled={mutation.busy}>
          <legend>{t("계속근로일 제외 기간")}</legend>
          <p>
            {t(
              "재직 기간 중 계속근로일에서 제외할 구간과 확인 근거를 입력하세요. 평균임금 제외 기간은 아래에서 따로 입력합니다.",
            )}
          </p>
          {serviceExcluded.map(({ key, reason, previous }, index) => (
            <fieldset className="severanceRow" key={key}>
              <legend>
                {t("계속근로 제외 근거")} {index + 1}
              </legend>
              <div className="severanceFields">
                <label className="workField">
                  {t("계속근로 제외 사유")}
                  <select
                    aria-label={t("계속근로 제외 사유")}
                    value={reason}
                    onChange={(event) =>
                      setServiceExcluded((rows) =>
                        rows.map((row) =>
                          row.key === key
                            ? {
                                ...row,
                                reason: event.target
                                  .value as ServiceExclusion["reason"],
                              }
                            : row,
                        ),
                      )
                    }
                  >
                    {Object.entries(serviceReasons).map(([value, label]) => (
                      <option key={value} value={value}>
                        {t(label)}
                      </option>
                    ))}
                  </select>
                </label>
                <TextField
                  label="제외 시작일"
                  name={key + "/from"}
                  type="date"
                  min={detail.hireDate}
                  max={detail.retiredOn}
                  defaultValue={previous?.from}
                  required
                />
                <TextField
                  label="제외 종료일"
                  name={key + "/to"}
                  type="date"
                  min={detail.hireDate}
                  max={detail.retiredOn}
                  defaultValue={previous?.to}
                  required
                />
                <TextField
                  label="증빙 문서"
                  name={key + "/evidenceRef"}
                  maxLength={160}
                  defaultValue={previous?.evidenceRef}
                  required
                />
                {reason === "AGREED_PERSONAL_LEAVE" ? (
                  <label className="workField">
                    {t("계속근로 제외 기준")}
                    <select
                      name={key + "/basis"}
                      aria-label={t("계속근로 제외 기준")}
                      defaultValue={
                        previous?.reason === reason ? previous.basis : ""
                      }
                      required
                    >
                      <option value="" disabled>
                        {t("선택")}
                      </option>
                      <option value="COLLECTIVE_AGREEMENT">
                        {t(serviceBases.COLLECTIVE_AGREEMENT)}
                      </option>
                      <option value="WORK_RULES">
                        {t(serviceBases.WORK_RULES)}
                      </option>
                    </select>
                  </label>
                ) : (
                  <TextField
                    label="해당 구간 4주 소정근로시간(분)"
                    name={key + "/hours"}
                    type="number"
                    min={0}
                    max={3599}
                    defaultValue={
                      previous?.reason === reason
                        ? previous.scheduledMinutes4Weeks
                        : undefined
                    }
                    required
                  />
                )}
              </div>
              <label className="severanceCheck">
                <input
                  type="checkbox"
                  name={key + "/protectedChecked"}
                  defaultChecked={previous?.protectedPeriodExcluded === false}
                  required
                />{" "}
                {t("법정 보호기간과 겹치지 않음을 확인했습니다.")}
              </label>
              <ActionButton
                onClick={() => {
                  setServiceExcluded((rows) =>
                    rows.filter((row) => row.key !== key),
                  );
                  setRecovery(t("계속근로일 제외 기간"));
                }}
              >
                {t("계속근로 제외행 제거")}
              </ActionButton>
            </fieldset>
          ))}
          <ActionButton
            onClick={() =>
              setServiceExcluded((rows) => [
                ...rows,
                { key: clientUuid(), reason: "AGREED_PERSONAL_LEAVE" },
              ])
            }
          >
            {t("계속근로 제외행 추가")}
          </ActionButton>
        </fieldset>
        <fieldset disabled={mutation.busy}>
          <legend>{t("귀속 기간별 임금")}</legend>
          <p>
            {t(
              "산정 기간의 날짜가 모두 연결되도록 월과 급여 근거별로 나눠 입력하세요. 확정 급여 총액과 기간에 귀속된 금액을 확인하세요.",
            )}
          </p>
          {wages.map(({ key, source, previous }, index) => (
            <fieldset className="severanceRow" key={key}>
              <legend>
                {t("임금 귀속행")} {index + 1}
              </legend>
              <div className="severanceFields">
                <label className="workField">
                  {t("임금 원천")}
                  <select
                    aria-label={t("임금 원천")}
                    value={source}
                    onChange={(event) =>
                      setWages((rows) =>
                        rows.map((row) =>
                          row.key === key
                            ? {
                                ...row,
                                source: event.target.value as Wage["source"],
                              }
                            : row,
                        ),
                      )
                    }
                  >
                    <option value="DIRECT">{t("직접 증빙")}</option>
                    {detail.payroll.length > 0 && (
                      <option value="PAYROLL">{t("확정 급여")}</option>
                    )}
                  </select>
                </label>
                {source === "PAYROLL" && (
                  <label className="workField">
                    {t("확정 급여 원천")}
                    <select
                      name={key + "/payrollRunId"}
                      aria-label={t("확정 급여 원천")}
                      defaultValue={
                        previous?.source === "PAYROLL"
                          ? previous.payrollRunId
                          : ""
                      }
                      required
                    >
                      <option value="" disabled>
                        {t("선택")}
                      </option>
                      {detail.payroll.map((run) => (
                        <option value={run.id} key={run.id}>
                          {run.month} / {formatDecimal(run.gross)} KRW
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {periodFields(key, previous)}
                {source === "PAYROLL" && (
                  <>
                    <TextField
                      label="같은 기간의 미지급임금(원)"
                      name={key + "/unpaid/amount"}
                      inputMode="numeric"
                      pattern={moneyPattern}
                      maxLength={16}
                      defaultValue={
                        previous?.source === "PAYROLL"
                          ? previous.unpaidWage?.amount
                          : undefined
                      }
                    />
                    <TextField
                      label="미지급임금 증빙"
                      name={key + "/unpaid/evidenceRef"}
                      maxLength={160}
                      defaultValue={
                        previous?.source === "PAYROLL"
                          ? previous.unpaidWage?.evidenceRef
                          : undefined
                      }
                    />
                  </>
                )}
              </div>
              {wages.length > 1 && (
                <ActionButton
                  aria-label={t("임금 귀속행 제외") + " " + (index + 1)}
                  onClick={() => {
                    setWages((rows) => rows.filter((row) => row.key !== key));
                    setRecovery(t("귀속 기간별 임금"));
                  }}
                >
                  {t("제외")}
                </ActionButton>
              )}
            </fieldset>
          ))}
          <ActionButton
            onClick={() =>
              setWages((rows) => [
                ...rows,
                { key: clientUuid(), source: "DIRECT" },
              ])
            }
          >
            {t("임금 귀속행 추가")}
          </ActionButton>
        </fieldset>
        <fieldset disabled={mutation.busy}>
          <legend>{t("평균임금 제외 기간과 금액")}</legend>
          <p>
            {t(
              "제외 기간이 임금 귀속행의 경계를 넘으면 기간과 금액을 해당 귀속행별로 나눠 입력하세요.",
            )}
          </p>
          {excluded.map(({ key, previous }, index) => (
            <fieldset className="severanceRow" key={key}>
              <legend>
                {t("평균임금 제외 근거")} {index + 1}
              </legend>
              <div className="severanceFields">
                <label className="workField">
                  {t("제외 사유")}
                  <select
                    name={key + "/reason"}
                    aria-label={t("제외 사유")}
                    defaultValue={previous?.reason ?? ""}
                    required
                  >
                    <option value="" disabled>
                      {t("선택")}
                    </option>
                    {Object.entries(exclusions).map(([value, label]) => (
                      <option key={value} value={value}>
                        {t(label)}
                      </option>
                    ))}
                  </select>
                </label>
                {periodFields(key, previous)}
              </div>
              <ActionButton
                aria-label={t("제외행 제거") + " " + (index + 1)}
                onClick={() => {
                  setExcluded((rows) => rows.filter((row) => row.key !== key));
                  setRecovery(t("제외 기간과 임금"));
                }}
              >
                {t("제외행 제거")}
              </ActionButton>
            </fieldset>
          ))}
          <ActionButton
            onClick={() =>
              setExcluded((rows) => [...rows, { key: clientUuid() }])
            }
          >
            {t("제외행 추가")}
          </ActionButton>
        </fieldset>
        <fieldset disabled={mutation.busy}>
          <legend>{t("별도 임금 근거")}</legend>
          <p>
            {t(
              "상여금과 연차수당은 기준에 해당하는 지급 원천 금액을 입력하세요. 일 통상임금은 산정 근거가 확인된 1일 금액을 입력하세요.",
            )}
          </p>
          <div className="severanceFields">
            {additions.map(([key, label]) => (
              <div key={key} className="severanceForm">
                <TextField
                  label={label + "(원)"}
                  name={key + "/amount"}
                  inputMode="decimal"
                  pattern={
                    key === "ordinaryDailyWage"
                      ? "(0|[1-9][0-9]{0,15})(\\.[0-9]{1,2})?"
                      : moneyPattern
                  }
                  maxLength={key === "ordinaryDailyWage" ? 19 : 16}
                  defaultValue={prior?.[key]?.amount}
                />
                <TextField
                  label={label + " 증빙"}
                  name={key + "/evidenceRef"}
                  maxLength={160}
                  defaultValue={prior?.[key]?.evidenceRef}
                />
              </div>
            ))}
          </div>
        </fieldset>
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        <div>
          <ActionButton type="submit" primary pending={mutation.busy}>
            {t("퇴직금 산정")}
          </ActionButton>
        </div>
      </form>
    </section>
  );
}
