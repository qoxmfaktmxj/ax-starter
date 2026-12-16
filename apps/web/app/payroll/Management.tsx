"use client";

import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { CheckboxField } from "@/packages/ui/workspace/CheckboxField";
import { Statement, won } from "./Statement";
import { RegimeBasis } from "./RegimeBasis";
import { SalaryBasisReview, StoredSalaryBasis } from "./SalaryBasis";
import { WithholdingSource } from "./Withholding";
import { InsuranceEvidence } from "./SocialInsurance";
import { InsuranceNoticeEditor } from "./InsuranceNoticeEditor";
import { CalculationForm } from "./CalculationForm";
import { ItemCatalog } from "./ItemCatalog";
import { usePayrollRun, type ManagementView } from "./usePayrollRun";

export function Management({
  view,
  month,
  reload,
}: {
  view: ManagementView;
  month: string;
  reload: () => void;
}) {
  const { t, dateFormat } = useLanguage();
  const run = usePayrollRun({ view, month, reload });
  const {
    mutation,
    basis,
    savedBasis,
    proration,
    insuranceNotices,
    staleInsurance,
    dirty,
    acknowledged,
    setAcknowledged,
    itemDirty,
    current,
    finalized,
    displayedSalary,
    staleSalary,
    employeeNo,
    insuranceEnabled,
    refreshNotices,
    finalize,
  } = run;

  return (
    <>
      {mutation.error && (
        <p role="alert" className="inboxError">
          {t(mutation.error)}
        </p>
      )}
      {insuranceEnabled && (
        <InsuranceNoticeEditor
          employeeNo={employeeNo}
          month={month}
          notices={insuranceNotices}
          readOnly={finalized || view.afterRetirementMonth}
          disabled={mutation.busy}
          refreshNotices={refreshNotices}
        />
      )}
      <section className="inboxPanel" aria-label={t("급여 계산")}>
        <h2>
          {view.employeeName} / {employeeNo}
        </h2>
        <p>
          {!proration && (
            <>
              {t("월 기본급")}{" "}
              {displayedSalary
                ? won(displayedSalary, dateFormat.resolvedOptions().locale)
                : t("미등록")}
              {" / "}
            </>
          )}
          {t(view.attendanceClosed ? "근태 마감" : "근태 미마감")}
        </p>
        <RegimeBasis periods={view.workRegimes} />
        {!finalized && basis && <SalaryBasisReview basis={basis} />}
        {!finalized && view.afterRetirementMonth && (
          <p>{t("퇴직월 이후의 급여는 처리할 수 없습니다.")}</p>
        )}
        {!finalized && !view.afterRetirementMonth && (
          <CalculationForm view={view} run={run} />
        )}
      </section>
      {current && <Statement item={current} management />}
      {current && savedBasis && <StoredSalaryBasis evidence={savedBasis} />}
      {current && Boolean(view.insuranceEvidence?.length) && (
        <InsuranceEvidence evidence={view.insuranceEvidence ?? []} />
      )}
      {current && view.withholdingEvidence && (
        <section className="inboxPanel" aria-label={t("소득세 산정 출처")}>
          <h2>{t("소득세 산정 출처")}</h2>
          <p>
            {view.withholdingEvidence.rate}% /{" "}
            {won(
              view.withholdingEvidence.incomeTax,
              dateFormat.resolvedOptions().locale,
            )}
          </p>
          <WithholdingSource evidence={view.withholdingEvidence} />
          {view.withholdingEvidence.source === "profile" &&
            view.withholdingEvidence.taxableMonthly && (
              <dl className="payrollFacts">
                <div>
                  <dt>{t("과세 월급(원)")}</dt>
                  <dd>
                    {won(
                      view.withholdingEvidence.taxableMonthly,
                      dateFormat.resolvedOptions().locale,
                    )}
                  </dd>
                </div>
                <div>
                  <dt>{t("비과세 식대(원)")}</dt>
                  <dd>
                    {won(
                      view.withholdingEvidence.nonTaxableAmount ?? "0",
                      dateFormat.resolvedOptions().locale,
                    )}
                  </dd>
                </div>
              </dl>
            )}
          {view.withholdingEvidence.overrideReason && (
            <p>
              {t("과세 프로필과 다른 값의 변경 사유")}:{" "}
              {view.withholdingEvidence.overrideReason}
            </p>
          )}
          {view.localIncomeTaxEvidence && (
            <p className="payrollWithholdingSource">
              {t("지방소득세")}{" "}
              {won(
                view.localIncomeTaxEvidence.amount,
                dateFormat.resolvedOptions().locale,
              )}{" "}
              / {t(view.localIncomeTaxEvidence.rule)} /{" "}
              <a
                href={view.localIncomeTaxEvidence.sourceUrl}
                target="_blank"
                rel="noreferrer"
              >
                {t("지방세법 제103조의13")}
              </a>
            </p>
          )}
        </section>
      )}
      {current && finalized && view.statutoryVerification && (
        <section className="inboxPanel" aria-label={t("법정 공제 검증 근거")}>
          <h2>{t("법정 공제 검증 근거")}</h2>
          <p>{view.statutoryVerification}</p>
        </section>
      )}
      {current && !finalized && !view.afterRetirementMonth && (
        <section className="inboxPanel" aria-label={t("급여 확정")}>
          {(dirty || staleInsurance || staleSalary) && (
            <p>{t("변경한 내용을 다시 계산한 뒤 확정할 수 있습니다.")}</p>
          )}
          <CheckboxField
            label="지급일, 지급/공제액 및 법정 공제 여부를 확인했습니다."
            checked={acknowledged}
            disabled={dirty || staleInsurance || staleSalary || mutation.busy}
            onChange={(e) => setAcknowledged(e.target.checked)}
          />
          <div className="inboxActions">
            <ActionButton
              primary
              pending={mutation.busy}
              disabled={
                dirty ||
                staleInsurance ||
                staleSalary ||
                itemDirty ||
                !acknowledged
              }
              onClick={finalize}
            >
              {t("급여 확정")}
            </ActionButton>
          </div>
        </section>
      )}
      <ItemCatalog run={run} />
    </>
  );
}
