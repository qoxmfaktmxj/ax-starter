"use client";

import type {
  LeaveAccrualInput,
  LeaveAccrualResult,
} from "@/packages/contracts/leave-accrual";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { Table, column } from "../manufacturing/Fields";

export const accrualKinds: Record<LeaveAccrualInput["kind"], string> = {
  FIRST_YEAR_MONTHLY: "첫해 월 개근 연차",
  ANNUAL: "연 단위 연차",
};

const results: Record<LeaveAccrualResult["status"], string> = {
  ELIGIBLE: "발생 대상",
  FUTURE: "발생일 전",
  EXPIRED: "사용기간 만료",
  NO_ENTITLEMENT: "발생 요건 미충족",
  REVIEW_REQUIRED: "증빙 확인 필요",
};

export function AccrualResult({ result }: { result: LeaveAccrualResult }) {
  const { t, language } = useLanguage();
  const number = new Intl.NumberFormat(language === "ko" ? "ko-KR" : "en-US");
  const amount = (value: number | null | undefined) =>
    value == null ? "-" : number.format(value);
  return (
    <section className="inboxPanel" aria-label={t("연차 발생 미리보기")}>
      <h2>{t("연차 발생 미리보기")}</h2>
      <p>
        {t(results[result.status])} / {t(accrualKinds[result.kind])}
      </p>
      <dl className="accrualTotals">
        <div>
          <dt>{t("근속 산정 기간")}</dt>
          <dd>
            {result.periodStart ?? "-"} ~ {result.periodEnd ?? "-"}
          </dd>
        </div>
        <div>
          <dt>{t("법정 발생일")}</dt>
          <dd>{result.validFrom ?? "-"}</dd>
        </div>
        <div>
          <dt>{t("사용 기한")}</dt>
          <dd>{result.validThrough ?? "-"}</dd>
        </div>
        <div>
          <dt>{t("발생 일수")}</dt>
          <dd>{amount(result.days)}</dd>
        </div>
        <div>
          <dt>{t("발생 시간(분)")}</dt>
          <dd>{amount(result.minutes)}</dd>
        </div>
        <div>
          <dt>{t("적용 기준")}</dt>
          <dd>{result.ruleVersion}</dd>
        </div>
      </dl>
      {result.scheduledDays != null && (
        <p>
          {t("소정근로일")} {amount(result.scheduledDays)} / {t("출근일")}{" "}
          {amount(result.attendedDays)} / {t("간주 출근일")}{" "}
          {amount(result.deemedDays)} / {t("확인 결근일")}{" "}
          {amount(result.confirmedAbsentDays)} / {t("미확인 일수")}{" "}
          {amount(result.unconfirmedDays)}
        </p>
      )}
      {result.reasons.length > 0 && (
        <section aria-label={t("발생 검토 사유")}>
          <h3>{t("발생 검토 사유")}</h3>
          <ul>
            {result.reasons.map((reason, index) => (
              <li key={index}>
                {reason.periodStart && reason.periodStart + " / "}
                {t(reason.message)}
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

export function AttendanceEvidence({
  months,
}: {
  months: LeaveAccrualInput["months"];
}) {
  return (
    <Table
      title="월별 근태 마감 기록"
      columns={[
        column("period", "증빙 기간"),
        column("scheduledDays", "소정근로일"),
        column("attendedDays", "출근일"),
        column("deemedDays", "간주 출근일"),
        column("confirmedAbsentDays", "확인 결근일"),
        column("unconfirmedDays", "미확인 일수"),
      ]}
      rows={months.map((month) => ({
        ...month,
        id: month.periodStart,
        period: month.periodStart + " ~ " + month.periodEnd,
      }))}
    />
  );
}
