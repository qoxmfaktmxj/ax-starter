"use client";

import type { PayrollTaxProfileSummary } from "@/packages/contracts/payroll-tax-profiles";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";

export function TaxProfileFacts({
  profile,
}: {
  profile: PayrollTaxProfileSummary;
}) {
  const { t } = useLanguage();
  return (
    <dl className="payrollFacts">
      <div>
        <dt>{t("과세 프로필 효력일")}</dt>
        <dd>{profile.effectiveFrom}</dd>
      </div>
      <div>
        <dt>{t("공제대상가족 수")}</dt>
        <dd>{profile.familyCount}</dd>
      </div>
      <div>
        <dt>{t("적격 자녀 수")}</dt>
        <dd>{profile.eligibleChildren}</dd>
      </div>
      <div>
        <dt>{t("원천징수 비율")}</dt>
        <dd>{profile.rate}%</dd>
      </div>
      <div>
        <dt>{t("식대 비과세")}</dt>
        <dd>{t(profile.mealExempt ? "적용" : "미적용")}</dd>
      </div>
    </dl>
  );
}
