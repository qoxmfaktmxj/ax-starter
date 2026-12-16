"use client";

import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { kinds, won } from "./Statement";
import { WithholdingChoice } from "./WithholdingChoice";
import { InsuranceChoice } from "./InsuranceChoice";
import type { ManagementView, PayrollRun } from "./usePayrollRun";

// 지급일, 기본급 검토, 법정 공제 근거, 수기 지급/공제 항목을 받아 급여를 계산한다.
export function CalculationForm({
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
    proration,
    prorationAmount,
    setProrationAmount,
    prorationReference,
    setProrationReference,
    statutoryVerification,
    setStatutoryVerification,
    needsTaxChoice,
    taxCodes,
    amounts,
    setAmounts,
    nextId,
    setNextId,
    setDirty,
    itemDirty,
    enabledItems,
    manualItems,
    statutoryItems,
    needsManualEvidence,
    salaryReady,
    insuranceEnabled,
    selectionInvalid,
    calculate,
    changePayDate,
    changeLine,
  } = run;

  return (
    <form className="payrollForm" onSubmit={calculate}>
      <fieldset disabled={mutation.busy}>
        <TextField
          label="지급일"
          type="date"
          value={payDate}
          required
          onChange={(e) => changePayDate(e.target.value)}
        />
        {view.suggestedPayDate && (
          <div className="inboxActions">
            <p>
              {t("추천 지급일")} {view.suggestedPayDate.payDate} /{" "}
              {view.suggestedPayDate.label}
            </p>
            <ActionButton
              disabled={payDate === view.suggestedPayDate.payDate}
              onClick={() => changePayDate(view.suggestedPayDate!.payDate)}
            >
              {t("추천 지급일 적용")}
            </ActionButton>
          </div>
        )}
        {proration && (
          <div className="payrollForm">
            <TextField
              label="검토한 월 기본급(원)"
              inputMode="numeric"
              pattern="0|[1-9][0-9]{0,15}"
              maxLength={16}
              value={prorationAmount}
              required
              onChange={(event) => {
                setProrationAmount(event.target.value);
                setDirty(true);
              }}
            />
            <div>
              <ActionButton
                onClick={() => {
                  setProrationAmount(proration.suggestedAmount);
                  setDirty(true);
                }}
              >
                {t("안분 후보 금액 적용")}
              </ActionButton>
            </div>
            <TextField
              label="월중 안분 검토 근거"
              maxLength={200}
              value={prorationReference}
              required
              onChange={(event) => {
                setProrationReference(event.target.value);
                setDirty(true);
              }}
            />
          </div>
        )}
        <p>
          {t(
            "근태는 검토에 사용합니다. 지급/공제액과 산정 근거를 입력하고, 법정 공제에는 별도로 확인한 금액을 입력하세요.",
          )}
        </p>
        <TextField
          label="법정 공제 검증 근거"
          hint="확인한 자료명과 적용연월/버전, 또는 공제 대상이 아닌 근거를 입력하세요."
          required={needsManualEvidence}
          maxLength={200}
          value={statutoryVerification}
          onChange={(e) => {
            setStatutoryVerification(e.target.value);
            setDirty(true);
          }}
        />
        <WithholdingChoice view={view} run={run} />
        {insuranceEnabled && <InsuranceChoice run={run} />}
        {view.benefits.length > 0 && (
          <div>
            <h3>{t("복리후생 자동 반영")}</h3>
            <ul>
              {view.benefits.map((entry) => (
                <li key={entry.id}>
                  {entry.name} / {t(kinds[entry.kind])} /{" "}
                  {won(entry.amount, dateFormat.resolvedOptions().locale)}
                </li>
              ))}
            </ul>
          </div>
        )}
        {amounts.map((line, index) => (
          <div className="payrollFormRow" key={line.id}>
            <label>
              {t("급여 항목")} {index + 1}
              <select
                value={line.code}
                onChange={(e) => changeLine(line.id, { code: e.target.value })}
                required
              >
                <option value="">{t("항목 선택")}</option>
                {line.code &&
                  !enabledItems.some((entry) => entry.code === line.code) && (
                    <option value={line.code}>
                      {line.code} / {t("사용 중지")}
                    </option>
                  )}
                {manualItems.map((entry) => (
                  <option
                    key={entry.code}
                    value={entry.code}
                    disabled={amounts.some(
                      (other) =>
                        other.id !== line.id && other.code === entry.code,
                    )}
                  >
                    {entry.name} / {t(kinds[entry.kind])}
                  </option>
                ))}
              </select>
            </label>
            <TextField
              label="금액(원)"
              inputMode="numeric"
              required
              pattern="[1-9][0-9]{0,13}"
              value={line.amount}
              onChange={(e) => changeLine(line.id, { amount: e.target.value })}
            />
            <TextField
              label="산정 근거"
              required
              maxLength={200}
              value={line.reason}
              onChange={(e) => changeLine(line.id, { reason: e.target.value })}
            />
            <ActionButton
              aria-label={t("급여 항목 삭제") + " " + (index + 1)}
              onClick={() => {
                setAmounts((previous) =>
                  previous.filter((entry) => entry.id !== line.id),
                );
                setDirty(true);
              }}
            >
              {t("삭제")}
            </ActionButton>
          </div>
        ))}
        <div className="inboxActions">
          <ActionButton
            disabled={
              manualItems.length <= amounts.length || amounts.length >= 50
            }
            onClick={() => {
              setAmounts((previous) => [
                ...previous,
                { id: nextId, code: "", amount: "", reason: "" },
              ]);
              setNextId(nextId + 1);
              setDirty(true);
            }}
          >
            {t("항목 추가")}
          </ActionButton>
          <ActionButton
            type="submit"
            primary
            pending={mutation.busy}
            disabled={
              !view.attendanceClosed ||
              !salaryReady ||
              itemDirty ||
              selectionInvalid ||
              needsTaxChoice ||
              taxCodes.some(
                (code) => !statutoryItems.some((i) => i.code === code),
              )
            }
          >
            {t("급여 계산")}
          </ActionButton>
        </div>
      </fieldset>
    </form>
  );
}
