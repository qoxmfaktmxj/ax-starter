"use client";

import {
  payrollInsuranceKinds,
  type PayrollInsuranceKind,
  type PayrollInsuranceNotice,
} from "@/packages/contracts/payroll-insurance";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { CheckboxField } from "@/packages/ui/workspace/CheckboxField";
import { won } from "./Statement";
import { InsuranceAmount, insuranceNames } from "./SocialInsurance";
import { useInsuranceNotice } from "./useInsuranceNotice";

export function InsuranceNoticeEditor({
  employeeNo,
  month,
  notices,
  readOnly,
  disabled,
  refreshNotices,
}: {
  employeeNo: string;
  month: string;
  notices: PayrollInsuranceNotice[];
  readOnly: boolean;
  disabled: boolean;
  refreshNotices: () => Promise<void>;
}) {
  const { t, dateFormat } = useLanguage();
  const locale = dateFormat.resolvedOptions().locale;
  const {
    mutation,
    kind,
    setKind,
    drafts,
    saved,
    setSaved,
    nextId,
    setNextId,
    stored,
    draft,
    outdated,
    edit,
    editAdjustment,
    discard,
    save,
  } = useInsuranceNotice({ employeeNo, month, notices, refreshNotices });

  return (
    <details className="inboxPanel payrollCatalog">
      <summary>{t("사회보험 월 고지")}</summary>
      <div className="payrollInsuranceNotice">
        <div className="payrollWithholdingFields">
          <label>
            {t("사회보험 구분")}
            <select
              value={kind}
              disabled={mutation.busy || disabled}
              onChange={(event) => {
                setKind(event.target.value as PayrollInsuranceKind);
                setSaved(false);
                mutation.setError("");
              }}
            >
              {payrollInsuranceKinds.map((value) => (
                <option key={value} value={value}>
                  {t(insuranceNames[value])}
                </option>
              ))}
            </select>
          </label>
          <dl className="payrollFacts">
            <div>
              <dt>{t("고지 귀속월")}</dt>
              <dd>{month}</dd>
            </div>
            <div>
              <dt>{t("저장한 근로자분")}</dt>
              <dd>
                {stored ? (
                  <InsuranceAmount amount={stored.totalAmount} />
                ) : (
                  t("미등록")
                )}
              </dd>
            </div>
          </dl>
        </div>
        {stored && (
          <p>
            {t("공단 고지 근거")} / {stored.reference}
          </p>
        )}
        {readOnly ? (
          <dl className="payrollFacts">
            {stored?.basisAmount && (
              <div>
                <dt>{t("고지 보험기준액(원)")}</dt>
                <dd>{won(stored.basisAmount, locale)}</dd>
              </div>
            )}
            {stored && (
              <div>
                <dt>{t("당월 근로자 고지액(원)")}</dt>
                <dd>{won(stored.ordinaryAmount, locale)}</dd>
              </div>
            )}
            {stored?.adjustments.map((row) => (
              <div key={row.sourceMonth + row.reference}>
                <dt>
                  {row.sourceMonth} / {row.reference}
                </dt>
                <dd>
                  <InsuranceAmount amount={row.amount} />
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <form className="payrollForm" onSubmit={save}>
            <fieldset disabled={mutation.busy || disabled}>
              <legend>{t("근로자 고지액 등록/수정")}</legend>
              <div className="payrollWithholdingFields">
                <TextField
                  label="고지 보험기준액(원)"
                  value={draft.basisAmount}
                  inputMode="numeric"
                  pattern="0|[1-9][0-9]{0,13}"
                  onChange={(event) =>
                    edit({ basisAmount: event.target.value })
                  }
                />
                <TextField
                  label="당월 근로자 고지액(원)"
                  value={draft.ordinaryAmount}
                  required
                  inputMode="numeric"
                  pattern="0|[1-9][0-9]{0,13}"
                  onChange={(event) =>
                    edit({ ordinaryAmount: event.target.value })
                  }
                />
                <TextField
                  label="공단 고지 근거"
                  value={draft.reference}
                  required
                  maxLength={160}
                  onChange={(event) => edit({ reference: event.target.value })}
                />
              </div>
              {draft.adjustments.map((row, index) => (
                <fieldset className="payrollInsuranceAdjustment" key={row.id}>
                  <legend>
                    {t("정산 내역")} {index + 1}
                  </legend>
                  <div className="payrollWithholdingFields">
                    <TextField
                      label="정산 대상월"
                      type="month"
                      value={row.sourceMonth}
                      required
                      onChange={(event) =>
                        editAdjustment(row.id, {
                          sourceMonth: event.target.value,
                        })
                      }
                    />
                    <label>
                      {t("정산 구분")}
                      <select
                        value={row.refund ? "refund" : "additional"}
                        onChange={(event) =>
                          editAdjustment(row.id, {
                            refund: event.target.value === "refund",
                          })
                        }
                      >
                        <option value="additional">{t("추가 공제")}</option>
                        <option value="refund">{t("반환")}</option>
                      </select>
                    </label>
                    <TextField
                      label="정산 금액(원)"
                      value={row.amount}
                      required
                      inputMode="numeric"
                      pattern="[1-9][0-9]{0,13}"
                      onChange={(event) =>
                        editAdjustment(row.id, { amount: event.target.value })
                      }
                    />
                    <TextField
                      label="정산 근거"
                      value={row.reference}
                      required
                      maxLength={160}
                      onChange={(event) =>
                        editAdjustment(row.id, {
                          reference: event.target.value,
                        })
                      }
                    />
                  </div>
                  <div>
                    <ActionButton
                      aria-label={t("정산 삭제") + " " + (index + 1)}
                      onClick={() =>
                        edit({
                          adjustments: draft.adjustments.filter(
                            (entry) => entry.id !== row.id,
                          ),
                        })
                      }
                    >
                      {t("삭제")}
                    </ActionButton>
                  </div>
                </fieldset>
              ))}
              {!outdated && (
                <div>
                  <ActionButton
                    disabled={draft.adjustments.length >= 24}
                    onClick={() => {
                      setNextId(nextId + 1);
                      edit({
                        adjustments: [
                          ...draft.adjustments,
                          {
                            id: nextId,
                            sourceMonth: "",
                            amount: "",
                            reference: "",
                            refund: false,
                          },
                        ],
                      });
                    }}
                  >
                    {t("정산 내역 추가")}
                  </ActionButton>
                </div>
              )}
              <CheckboxField
                label="공단 고지와 근로자 부담 정산 근거를 확인했습니다."
                checked={draft.confirmed}
                onChange={(event) => edit({ confirmed: event.target.checked })}
              />
              <div className="inboxActions">
                <ActionButton
                  type="submit"
                  primary
                  pending={mutation.busy}
                  disabled={!draft.confirmed || outdated}
                >
                  {t("사회보험 고지 저장")}
                </ActionButton>
                {drafts[kind] && (
                  <ActionButton onClick={discard}>
                    {t("편집 취소")}
                  </ActionButton>
                )}
                {mutation.error && (
                  <ActionButton
                    onClick={() => void mutation.run(refreshNotices)}
                  >
                    {t("고지 다시 조회")}
                  </ActionButton>
                )}
              </div>
              {outdated && (
                <p role="alert">
                  {t(
                    "고지가 변경되었습니다. 편집을 취소하고 최신 고지를 확인하세요.",
                  )}
                </p>
              )}
            </fieldset>
          </form>
        )}
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        {saved && <p role="status">{t("사회보험 고지를 저장했습니다.")}</p>}
      </div>
    </details>
  );
}
