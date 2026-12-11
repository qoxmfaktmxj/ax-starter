"use client";

import type {
  PayrollSalaryBasis,
  PayrollSalaryBasisEvidence,
  PayrollSalarySegment,
} from "@/packages/contracts/payroll";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { won } from "./Statement";

function Segments({ segments }: { segments: PayrollSalarySegment[] }) {
  const { t, dateFormat } = useLanguage();
  return (
    <ul aria-label={t("기본급 적용 구간")}>
      {segments.map((segment) => (
        <li key={segment.profileId + "/" + segment.from}>
          {segment.from} ~ {segment.to} / {t("월 기본급")}{" "}
          {won(segment.monthlySalary, dateFormat.resolvedOptions().locale)}
        </li>
      ))}
    </ul>
  );
}

export function SalaryBasisReview({ basis }: { basis: PayrollSalaryBasis }) {
  const { t, dateFormat } = useLanguage();
  return (
    <section aria-label={t("적용월 기본급 기준")}>
      <h3>{t("적용월 기본급 기준")}</h3>
      {basis.status === "blocked" ? (
        <p role="status">{t(basis.reason)}</p>
      ) : (
        <>
          {basis.status === "proration" && (
            <p>
              {t(
                "월중 기본급 변경이 있습니다. 구간과 일할 계산 후보를 검토해 적용 금액과 근거를 입력하세요.",
              )}
            </p>
          )}
          <Segments segments={basis.segments} />
          {basis.status === "proration" && (
            <p>
              {t("달력일 기준 안분 후보")}{" "}
              {won(basis.suggestedAmount, dateFormat.resolvedOptions().locale)}
            </p>
          )}
        </>
      )}
    </section>
  );
}

export function StoredSalaryBasis({
  evidence,
}: {
  evidence: PayrollSalaryBasisEvidence;
}) {
  const { t, dateFormat } = useLanguage();
  return (
    <section className="inboxPanel" aria-label={t("저장한 기본급 산정 근거")}>
      <h2>{t("저장한 기본급 산정 근거")}</h2>
      <p>
        {t(
          evidence.method === "single" ? "단일 급여 기준" : "검토한 월중 안분",
        )}{" "}
        / {won(evidence.baseAmount, dateFormat.resolvedOptions().locale)}
      </p>
      {evidence.reference && <p>{evidence.reference}</p>}
      <Segments segments={evidence.segments} />
    </section>
  );
}
