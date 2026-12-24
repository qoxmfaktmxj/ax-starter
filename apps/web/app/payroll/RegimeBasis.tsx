"use client";

import type { PayrollRegimeBasis } from "@/packages/contracts/payroll";
import { workRegimeLabels } from "@/packages/contracts/work-regimes";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";

export function RegimeBasis({ periods }: { periods?: PayrollRegimeBasis[] }) {
  const { t } = useLanguage();
  if (!periods?.length) return null;
  return (
    <section aria-label={t("근무제별 월 근태 근거")}>
      <h3>{t("근무제별 월 근태 근거")}</h3>
      <p>
        {t(
          "월 근태 마감에서 가져온 시간입니다. 근무제 기간 정산과 수당 검토는 별도로 진행합니다.",
        )}
      </p>
      <ul>
        {periods.map((period) => (
          <li key={period.assignmentId}>
            <strong>
              {t(workRegimeLabels[period.kind])} / {period.from} ~ {period.to}
            </strong>
            <dl className="payrollFacts">
              {period.standardDayMinutes && (
                <div>
                  <dt>{t("합의 표준근로시간(분)")}</dt>
                  <dd>{period.standardDayMinutes}</dd>
                </div>
              )}
              <div>
                <dt>{t("월 예정(분)")}</dt>
                <dd>{period.plannedMinutes}</dd>
              </div>
              <div>
                <dt>{t("월 실근로(분)")}</dt>
                <dd>{period.workedMinutes}</dd>
              </div>
              <div>
                <dt>{t("승인 휴가(분)")}</dt>
                <dd>{period.approvedLeaveMinutes}</dd>
              </div>
              <div>
                <dt>{t("근무제 배정 ID")}</dt>
                <dd>{period.assignmentId}</dd>
              </div>
            </dl>
          </li>
        ))}
      </ul>
    </section>
  );
}
