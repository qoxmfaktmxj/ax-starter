"use client";

import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { InsuranceAmount, insuranceNames } from "./SocialInsurance";
import type { PayrollRun } from "./usePayrollRun";

// 저장된 사회보험 고지마다 급여에 반영할 법정 공제 항목을 고른다.
export function InsuranceChoice({ run }: { run: PayrollRun }) {
  const { t } = useLanguage();
  const {
    taxCodes,
    insuranceNotices,
    insuranceChoices,
    insurance,
    staleInsurance,
    statutoryItems,
    chooseInsurance,
  } = run;

  return (
    <section
      className="payrollInsuranceNotice"
      aria-label={t("사회보험 고지 적용")}
    >
      <h3>{t("사회보험 고지 적용")}</h3>
      {staleInsurance && (
        <p role="status">
          {t("변경된 사회보험 고지를 확인하고 공제 항목을 다시 선택하세요.")}
        </p>
      )}
      {!insuranceNotices.length && (
        <p>{t("이 사원의 귀속월 사회보험 고지가 없습니다.")}</p>
      )}
      {insuranceNotices.map((notice) => {
        const applied = insuranceChoices[notice.id] ?? "";
        return (
          <div key={notice.id} className="payrollWithholdingFields">
            <div>
              <strong>{t(insuranceNames[notice.kind])}</strong>
              <p>
                <InsuranceAmount amount={notice.totalAmount} /> /{" "}
                {notice.reference}
              </p>
            </div>
            <label>
              {t(insuranceNames[notice.kind])} {t("공제 항목")}
              <select
                value={applied}
                onChange={(event) =>
                  chooseInsurance(notice, event.target.value)
                }
              >
                <option value="">{t("급여에 반영하지 않음")}</option>
                {applied &&
                  !statutoryItems.some(({ code }) => code === applied) && (
                    <option value={applied}>
                      {applied} / {t("사용 중지")}
                    </option>
                  )}
                {statutoryItems.map((item) => (
                  <option
                    key={item.code}
                    value={item.code}
                    disabled={
                      taxCodes.includes(item.code) ||
                      insurance.some(
                        (row) =>
                          row.noticeId !== notice.id &&
                          row.itemCode === item.code,
                      )
                    }
                  >
                    {item.name} / {item.code}
                  </option>
                ))}
              </select>
            </label>
          </div>
        );
      })}
    </section>
  );
}
