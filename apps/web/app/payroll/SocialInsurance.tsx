"use client";

import { useState, type FormEvent } from "react";
import type {
  PayrollInsuranceEvidence,
  PayrollInsuranceKind,
} from "@/packages/contracts/payroll-insurance";
import {
  socialInsuranceEstimateInput,
  type SocialInsuranceEstimate,
} from "@/packages/contracts/social-insurance";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { postJson } from "@/packages/ui/request";
import { useSessionExpiry } from "../NavigationGuard";
import { useMutation } from "../PageShell";
import { currentMonth, won } from "./Statement";

export const insuranceNames: Record<PayrollInsuranceKind, string> = {
  pension: "국민연금",
  health: "건강보험",
  longTermCare: "장기요양보험",
  employment: "고용보험",
};

const estimateFields = [
  ["pensionMonthlyIncome", "국민연금 기준소득월액(원)"],
  ["healthMonthlyRemuneration", "건강보험 보수월액(원)"],
  ["employmentMonthlyRemuneration", "고용보험 월평균보수(원)"],
] as const;

export function SocialInsuranceEstimatePanel() {
  const { t, dateFormat } = useLanguage();
  const locale = dateFormat.resolvedOptions().locale;
  const unauthorized = useSessionExpiry();
  const mutation = useMutation();
  const [month, setMonth] = useState(currentMonth);
  const [basis, setBasis] = useState({
    pensionMonthlyIncome: "",
    healthMonthlyRemuneration: "",
    employmentMonthlyRemuneration: "",
  });
  const [result, setResult] = useState<{
    key: string;
    estimate: SocialInsuranceEstimate;
  }>();
  const input = socialInsuranceEstimateInput.safeParse({
    month,
    pensionMonthlyIncome: basis.pensionMonthlyIncome || null,
    healthMonthlyRemuneration: basis.healthMonthlyRemuneration || null,
    employmentMonthlyRemuneration: basis.employmentMonthlyRemuneration || null,
  });
  const key = input.success ? JSON.stringify(input.data) : "";
  const estimate = key === result?.key ? result?.estimate : undefined;
  function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!input.success) return;
    void mutation.run(async () => {
      const quote = await postJson<SocialInsuranceEstimate>(
        "/api/payroll/insurance-estimate",
        input.data,
        unauthorized,
      );
      setResult({ key, estimate: quote });
    });
  }
  return (
    <section className="inboxPanel" aria-label={t("사회보험 예상액")}>
      <h2>{t("사회보험 예상액")}</h2>
      <p>
        {t(
          "입력한 보험기준액으로 근로자 부담 예상액을 계산합니다. 장기요양보험은 건강보험 기준을 사용합니다.",
        )}
      </p>
      <form className="payrollForm" onSubmit={lookup}>
        <fieldset disabled={mutation.busy}>
          <div className="payrollWithholdingFields">
            <TextField
              label="보험료 귀속월"
              type="month"
              value={month}
              required
              onChange={(event) => setMonth(event.target.value)}
            />
            {estimateFields.map(([field, label]) => (
              <TextField
                key={field}
                label={label}
                inputMode="numeric"
                pattern="0|[1-9][0-9]{0,15}"
                value={basis[field]}
                onChange={(event) =>
                  setBasis({ ...basis, [field]: event.target.value })
                }
              />
            ))}
          </div>
          <div>
            <ActionButton
              type="submit"
              primary
              pending={mutation.busy}
              disabled={
                !input.success || Object.values(basis).every((value) => !value)
              }
            >
              {t("보험 예상액 조회")}
            </ActionButton>
          </div>
        </fieldset>
      </form>
      {mutation.error && (
        <p role="alert" className="inboxError">
          {t(mutation.error)}
        </p>
      )}
      {estimate && (
        <section
          className="payrollInsuranceNotice"
          aria-label={t("근로자 부담 예상액")}
        >
          <h3>
            {t("근로자 부담 예상액")} / {estimate.month}
          </h3>
          <dl className="payrollFacts">
            <div>
              <dt>{t(insuranceNames.pension)}</dt>
              <dd>
                {estimate.basis.pensionStandardMonthlyIncome === null
                  ? t("기준 미입력")
                  : won(estimate.nationalPension, locale)}
              </dd>
            </div>
            <div>
              <dt>{t(insuranceNames.health)}</dt>
              <dd>
                {estimate.basis.healthMonthlyRemuneration === null
                  ? t("기준 미입력")
                  : won(estimate.healthInsurance, locale)}
              </dd>
            </div>
            <div>
              <dt>{t(insuranceNames.longTermCare)}</dt>
              <dd>
                {estimate.basis.healthMonthlyRemuneration === null
                  ? t("기준 미입력")
                  : won(estimate.longTermCare, locale)}
              </dd>
            </div>
            <div>
              <dt>{t(insuranceNames.employment)}</dt>
              <dd>
                {estimate.basis.employmentMonthlyRemuneration === null
                  ? t("기준 미입력")
                  : won(estimate.employmentInsurance, locale)}
              </dd>
            </div>
            <div>
              <dt>{t("예상 합계")}</dt>
              <dd>
                <strong>{won(estimate.total, locale)}</strong>
              </dd>
            </div>
          </dl>
          {estimate.basis.pensionStandardMonthlyIncome !== null && (
            <p>
              {t("적용한 국민연금 기준소득월액")} /{" "}
              {won(estimate.basis.pensionStandardMonthlyIncome, locale)}
            </p>
          )}
          <p>
            {t(
              "급여 공제는 사원별 월 고지에서 확인한 근로자 부담분을 선택해 반영하세요.",
            )}
          </p>
        </section>
      )}
    </section>
  );
}

export function InsuranceAmount({ amount }: { amount: string }) {
  const { t, dateFormat } = useLanguage();
  return (
    <>
      {t(amount.startsWith("-") ? "반환" : "공제")}{" "}
      {won(amount.replace(/^-/, ""), dateFormat.resolvedOptions().locale)}
    </>
  );
}

export function InsuranceEvidence({
  evidence,
}: {
  evidence: PayrollInsuranceEvidence[];
}) {
  const { t } = useLanguage();
  return (
    <section className="inboxPanel" aria-label={t("사회보험 적용 근거")}>
      <h2>{t("사회보험 적용 근거")}</h2>
      <ul className="payrollAmounts">
        {evidence.map(({ itemCode, notice }) => (
          <li key={notice.id}>
            <div>
              <strong>{t(insuranceNames[notice.kind])}</strong>
              <span>{itemCode}</span>
            </div>
            <strong>
              <InsuranceAmount amount={notice.totalAmount} />
            </strong>
            <p>
              {notice.month} / {notice.reference}
            </p>
            {notice.adjustments.map((row) => (
              <p key={row.sourceMonth + row.reference}>
                {row.sourceMonth} / <InsuranceAmount amount={row.amount} /> /{" "}
                {row.reference}
              </p>
            ))}
          </li>
        ))}
      </ul>
    </section>
  );
}
