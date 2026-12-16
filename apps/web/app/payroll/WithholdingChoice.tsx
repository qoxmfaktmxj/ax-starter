"use client";

import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { won } from "./Statement";
import { WithholdingLookup } from "./Withholding";
import { TaxProfileFacts } from "./TaxProfile";
import type { ManagementView, PayrollRun } from "./usePayrollRun";

// 소득세를 과세 프로필, 공식 간이세액 조회, 수기 입력 중 무엇으로 반영할지 고른다.
export function WithholdingChoice({
  view,
  run,
}: {
  view: ManagementView;
  run: PayrollRun;
}) {
  const { t, dateFormat } = useLanguage();
  const {
    mutation,
    payDate,
    incomeItem,
    setIncomeItem,
    withholding,
    setWithholding,
    needsTaxChoice,
    setNeedsTaxChoice,
    localItem,
    setLocalItem,
    overrideReason,
    setOverrideReason,
    profileIncomeItem,
    setProfileIncomeItem,
    profileLocalItem,
    setProfileLocalItem,
    setAmounts,
    setDirty,
    withholdingItems,
  } = run;

  return (
    <>
      <section className="payrollInsuranceNotice" aria-label={t("과세 프로필")}>
        <h3>{t("과세 프로필")}</h3>
        {view.taxProfile ? (
          <TaxProfileFacts profile={view.taxProfile} />
        ) : (
          <p>
            {t(
              "기준 지급일에 적용되는 과세 프로필이 없습니다. 사원별 급여 기준에서 등록하거나 간이세액을 직접 조회하세요.",
            )}
          </p>
        )}
        {view.taxProfile && withholdingItems.length > 1 && !withholding && (
          <div className="payrollWithholdingFields">
            <label>
              {t("소득세 반영 항목")}
              <select
                value={profileIncomeItem}
                onChange={(e) => setProfileIncomeItem(e.target.value)}
              >
                <option value="">{t("항목 선택")}</option>
                {withholdingItems.map((option) => (
                  <option
                    key={option.code}
                    value={option.code}
                    disabled={option.code === profileLocalItem}
                  >
                    {option.name} / {option.code}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("지방소득세 반영 항목")}
              <select
                value={profileLocalItem}
                onChange={(e) => setProfileLocalItem(e.target.value)}
              >
                <option value="">{t("항목 선택")}</option>
                {withholdingItems.map((option) => (
                  <option
                    key={option.code}
                    value={option.code}
                    disabled={option.code === profileIncomeItem}
                  >
                    {option.name} / {option.code}
                  </option>
                ))}
              </select>
            </label>
            <div>
              <ActionButton
                disabled={
                  !withholdingItems.some((i) => i.code === profileIncomeItem) ||
                  !withholdingItems.some((i) => i.code === profileLocalItem) ||
                  profileIncomeItem === profileLocalItem
                }
                onClick={() => {
                  setWithholding({
                    source: "profile",
                    itemCode: profileIncomeItem,
                    localTaxItemCode: profileLocalItem,
                  });
                  setAmounts((current) =>
                    current.filter(
                      (line) =>
                        line.code !== profileIncomeItem &&
                        line.code !== profileLocalItem,
                    ),
                  );
                  setNeedsTaxChoice(false);
                  setDirty(true);
                }}
              >
                {t("과세 프로필로 소득세/지방소득세 계산")}
              </ActionButton>
            </div>
          </div>
        )}
      </section>
      {withholdingItems.length > 0 && !withholding && (
        <details className="payrollCatalog">
          <summary>{t("공식 간이세액 반영")}</summary>
          <div className="payrollWithholdingFields">
            <label>
              {t("소득세 반영 항목")}
              <select
                value={incomeItem}
                onChange={(e) => setIncomeItem(e.target.value)}
              >
                <option value="">{t("항목 선택")}</option>
                {withholdingItems.map((option) => (
                  <option
                    key={option.code}
                    value={option.code}
                    disabled={option.code === localItem}
                  >
                    {option.name} / {option.code}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("지방소득세 반영 항목")}
              <select
                value={localItem}
                onChange={(e) => setLocalItem(e.target.value)}
              >
                <option value="">{t("반영하지 않음")}</option>
                {withholdingItems.map((option) => (
                  <option
                    key={option.code}
                    value={option.code}
                    disabled={option.code === incomeItem}
                  >
                    {option.name} / {option.code}
                  </option>
                ))}
              </select>
            </label>
            {view.taxProfile && (
              <TextField
                label="과세 프로필과 다른 값의 변경 사유"
                hint="공제대상가족 수, 자녀 수, 비율이 과세 프로필과 다를 때 입력하세요."
                maxLength={200}
                value={overrideReason}
                onChange={(e) => setOverrideReason(e.target.value)}
              />
            )}
          </div>
          <p>
            {t(
              "선택한 소득세 항목을 조회 세액으로 바꿉니다. 다른 법정 공제는 근거를 확인해 별도로 입력하세요.",
            )}
          </p>
          <WithholdingLookup
            fixedPayDate={payDate}
            applyDisabled={
              !withholdingItems.some((i) => i.code === incomeItem) ||
              localItem === incomeItem
            }
            onApply={(quote, inputs) => {
              const profile = view.taxProfile;
              const differs = Boolean(
                profile &&
                (profile.familyCount !== inputs.familyCount ||
                  profile.eligibleChildren !== inputs.eligibleChildren ||
                  profile.rate !== inputs.rate),
              );
              const reason = overrideReason.trim();
              if (differs && !reason) {
                mutation.setError(
                  "과세 프로필과 다른 공제대상가족 수, 자녀 수, 원천징수 비율로 계산하려면 변경 사유를 입력하세요.",
                );
                return;
              }
              mutation.setError("");
              setWithholding({
                inputs,
                itemCode: incomeItem,
                expectedTax: quote.incomeTax,
                sourceSha256: quote.sourceSha256,
                ...(localItem ? { localTaxItemCode: localItem } : {}),
                ...(differs ? { overrideReason: reason } : {}),
              });
              setAmounts((current) =>
                current.filter(
                  (line) => line.code !== incomeItem && line.code !== localItem,
                ),
              );
              setNeedsTaxChoice(false);
              setDirty(true);
            }}
          />
        </details>
      )}
      {withholding && (
        <div className="inboxActions">
          <p>
            {"expectedTax" in withholding ? (
              <>
                {t("조회한 소득세")}{" "}
                {won(
                  withholding.expectedTax,
                  dateFormat.resolvedOptions().locale,
                )}
              </>
            ) : (
              t("과세 프로필로 소득세와 지방소득세를 계산합니다.")
            )}
          </p>
          <ActionButton
            onClick={() => {
              setWithholding(undefined);
              setNeedsTaxChoice(false);
              setDirty(true);
            }}
          >
            {t("수기 소득세로 전환")}
          </ActionButton>
        </div>
      )}
      {needsTaxChoice && (
        <div className="inboxActions">
          <p>
            {t("다시 계산할 때 간이세액을 다시 조회하거나 수기로 입력하세요.")}
          </p>
          <ActionButton
            onClick={() => {
              setNeedsTaxChoice(false);
              setDirty(true);
            }}
          >
            {t("수기 소득세로 전환")}
          </ActionButton>
        </div>
      )}
    </>
  );
}
