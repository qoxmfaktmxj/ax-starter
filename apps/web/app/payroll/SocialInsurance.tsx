"use client";

import { useState, type FormEvent } from "react";
import {
  payrollInsuranceKinds,
  type PayrollInsuranceEvidence,
  type PayrollInsuranceKind,
  type PayrollInsuranceNotice,
} from "@/packages/contracts/payroll-insurance";
import {
  socialInsuranceEstimateInput,
  type SocialInsuranceEstimate,
} from "@/packages/contracts/social-insurance";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { postJson } from "../approvals/client";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
} from "../purchasing/PurchaseNavigation";
import { useMutation } from "../purchasing/Workspace";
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
  const unauthorized = usePurchaseExpiry();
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

type AdjustmentDraft = {
  id: number;
  sourceMonth: string;
  amount: string;
  reference: string;
  refund: boolean;
};
type NoticeDraft = {
  rowVersion: number | null;
  basisAmount: string;
  ordinaryAmount: string;
  reference: string;
  adjustments: AdjustmentDraft[];
  confirmed: boolean;
};
function noticeDraft(notice?: PayrollInsuranceNotice): NoticeDraft {
  return {
    rowVersion: notice?.rowVersion ?? null,
    basisAmount: notice?.basisAmount ?? "",
    ordinaryAmount: notice?.ordinaryAmount ?? "",
    reference: notice?.reference ?? "",
    adjustments:
      notice?.adjustments.map((entry, id) => ({
        id,
        sourceMonth: entry.sourceMonth,
        refund: entry.amount.startsWith("-"),
        amount: entry.amount.replace(/^-/, ""),
        reference: entry.reference,
      })) ?? [],
    confirmed: false,
  };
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
  const mutation = useMutation();
  const [kind, setKind] = useState<PayrollInsuranceKind>("pension");
  const [drafts, setDrafts] = useState<
    Partial<Record<PayrollInsuranceKind, NoticeDraft>>
  >({});
  const [saved, setSaved] = useState(false);
  const [nextId, setNextId] = useState(24);
  const stored = notices.find((notice) => notice.kind === kind);
  const draft = drafts[kind] ?? noticeDraft(stored);
  const outdated = draft.rowVersion !== (stored?.rowVersion ?? null);
  usePurchaseDraft({
    dirty: Object.keys(drafts).length > 0,
    busy: mutation.busy,
  });

  function edit(update: Partial<NoticeDraft>) {
    setSaved(false);
    setDrafts({
      ...drafts,
      [kind]: { ...draft, ...update, confirmed: update.confirmed ?? false },
    });
  }
  function editAdjustment(id: number, update: Partial<AdjustmentDraft>) {
    edit({
      adjustments: draft.adjustments.map((row) =>
        row.id === id ? { ...row, ...update } : row,
      ),
    });
  }
  function discard() {
    const remaining = { ...drafts };
    delete remaining[kind];
    setDrafts(remaining);
    setSaved(false);
    mutation.setError("");
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft.confirmed || outdated) return;
    void mutation.run(async () => {
      await mutation.send("/api/payroll", {
        action: "saveInsuranceNotice",
        employeeNo,
        month,
        kind,
        rowVersion: draft.rowVersion,
        basisAmount: draft.basisAmount || null,
        ordinaryAmount: draft.ordinaryAmount,
        reference: draft.reference,
        adjustments: draft.adjustments.map((row) => ({
          sourceMonth: row.sourceMonth,
          amount: row.refund ? "-" + row.amount : row.amount,
          reference: row.reference,
        })),
        confirmed: true,
      });
      discard();
      await refreshNotices();
      setSaved(true);
    });
  }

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
              <label className="payrollCheck">
                <input
                  type="checkbox"
                  checked={draft.confirmed}
                  onChange={(event) =>
                    edit({ confirmed: event.target.checked })
                  }
                />
                {t("공단 고지와 근로자 부담 정산 근거를 확인했습니다.")}
              </label>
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
