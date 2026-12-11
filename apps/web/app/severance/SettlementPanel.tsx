"use client";

import { useState } from "react";
import type { SeveranceTaxResult } from "@/packages/contracts/severance-tax";
import { calculateSeveranceTax } from "@/packages/core/severance-tax";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import { useMutation } from "../purchasing/Workspace";
import { severanceUrl, type Detail } from "./EvidenceForm";

const taxRows = [
  ["serviceYears", "근속연수(년)"],
  ["serviceMonths", "근속월수"],
  ["excludedMonths", "근속 제외월수"],
  ["retirementIncome", "퇴직소득금액(원)"],
  ["serviceYearDeduction", "근속연수공제(원)"],
  ["convertedSalary", "환산급여(원)"],
  ["convertedSalaryDeduction", "환산급여공제(원)"],
  ["taxBase", "퇴직소득 과세표준(원)"],
  ["convertedTax", "환산산출세액(원)"],
  ["incomeTax", "퇴직소득세 산출세액(원)"],
  ["localIncomeTax", "퇴직소득분 지방소득세(원)"],
] as const;
const payoutRows = [
  ["irpTransfer", "IRP 이전액(원)"],
  ["deferredIncomeTax", "이연퇴직소득세(원)"],
  ["deferredLocalIncomeTax", "이연 지방소득세(원)"],
  ["withheldIncomeTax", "원천징수 퇴직소득세(원)"],
  ["withheldLocalIncomeTax", "원천징수 지방소득세(원)"],
  ["cashPayout", "현금 지급액(원)"],
] as const;
const moneyPattern = /^(0|[1-9][0-9]{0,15})$/;
const amount = (value: number | string | null | undefined) =>
  value == null ? "-" : formatDecimal(String(value));

function TaxFields({ tax }: { tax: SeveranceTaxResult }) {
  const { t } = useLanguage();
  return (
    <>
      <h3>{t("퇴직소득세 계산")}</h3>
      <dl className="severanceFields severanceTotals">
        {taxRows.map(([key, label]) => (
          <div key={key}>
            <dt>{t(label)}</dt>
            <dd>{amount(tax[key])}</dd>
          </div>
        ))}
      </dl>
      <h3>{t("지급 구분")}</h3>
      <dl className="severanceFields severanceTotals">
        {payoutRows.map(([key, label]) => (
          <div key={key}>
            <dt>{t(label)}</dt>
            <dd>{amount(tax[key])}</dd>
          </div>
        ))}
        <div>
          <dt>{t("세액 적용 기준")}</dt>
          <dd>{tax.ruleVersion}</dd>
        </div>
      </dl>
      {tax.issues.length > 0 && (
        <ul aria-label={t("퇴직소득세 검토 항목")}>
          {tax.issues.map((issue) => (
            <li key={issue.code}>{t(issue.message)}</li>
          ))}
        </ul>
      )}
    </>
  );
}

export function SettlementPanel({
  detail,
  draft,
  refresh,
}: {
  detail: Detail;
  draft: NonNullable<Detail["draft"]>;
  refresh: () => void;
}) {
  const { t, dateFormat } = useLanguage();
  const mutation = useMutation();
  const [payoutDate, setPayoutDate] = useState("");
  const [irpAmount, setIrpAmount] = useState("");
  const [irpEvidence, setIrpEvidence] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const settlement = draft.settlement;
  if (settlement)
    return (
      <section className="inboxPanel" aria-label={t("퇴직소득세와 지급 전표")}>
        <h2>{t("퇴직소득세와 지급 전표")}</h2>
        <dl className="severanceFields severanceTotals">
          <div>
            <dt>{t("전표 번호")}</dt>
            <dd>{settlement.journalNo}</dd>
          </div>
          <div>
            <dt>{t("퇴직금 지급일")}</dt>
            <dd>{settlement.payoutDate}</dd>
          </div>
          <div>
            <dt>{t("지급 확정 시각")}</dt>
            <dd>{dateFormat.format(new Date(settlement.settledAt))}</dd>
          </div>
          <div>
            <dt>{t("IRP 이전 증빙")}</dt>
            <dd>{settlement.irpTransfer?.evidenceRef ?? "-"}</dd>
          </div>
        </dl>
        <TaxFields tax={settlement.tax} />
      </section>
    );
  if (!draft.finalizedAt || draft.result.status !== "CALCULATED") return null;
  const irpValid = !irpAmount || moneyPattern.test(irpAmount);
  const preview =
    draft.result.grossWon && irpValid
      ? calculateSeveranceTax({
          retirementIncome: draft.result.grossWon,
          hireDate: detail.hireDate,
          lastEmploymentDate: detail.retiredOn,
          serviceExclusions: (draft.evidence.serviceExclusions ?? []).map(
            ({ from, to }) => ({ from, to }),
          ),
          irpTransfer: irpAmount || "0",
        })
      : null;
  // 자동 산정 범위가 아닌 건은 확인과 확정을 모두 막고 이유를 행동 옆에 둔다.
  const blocked = preview?.status === "REVIEW_REQUIRED";
  const ready =
    preview?.status === "CALCULATED" &&
    payoutDate >= detail.retiredOn &&
    (!irpAmount || irpAmount === "0" || irpEvidence.trim().length > 0);
  return (
    <section className="inboxPanel" aria-label={t("퇴직소득세와 지급 전표")}>
      <h2>{t("퇴직소득세와 지급 전표")}</h2>
      <p>
        {t(
          "확정 퇴직금으로 퇴직소득세를 계산합니다. IRP로 이전하는 금액은 과세를 이연하고, 확정하면 지급 전표를 기록합니다. 실제 이체는 하지 않습니다.",
        )}
      </p>
      <div className="severanceFields">
        <TextField
          label="퇴직금 지급일"
          name="payoutDate"
          type="date"
          min={detail.retiredOn}
          value={payoutDate}
          onChange={(event) => setPayoutDate(event.target.value)}
          required
        />
        <TextField
          label="IRP 이전액(원)"
          name="irpAmount"
          inputMode="numeric"
          value={irpAmount}
          error={irpValid ? undefined : "금액은 0 이상의 정수로 입력하세요."}
          onChange={(event) => setIrpAmount(event.target.value.trim())}
        />
        <TextField
          label="IRP 이전 증빙"
          name="irpEvidence"
          maxLength={160}
          value={irpEvidence}
          disabled={!irpAmount || irpAmount === "0"}
          onChange={(event) => setIrpEvidence(event.target.value)}
        />
      </div>
      {preview && (
        <>
          <p role="status">
            {t("미리보기입니다. 확정할 때 서버에서 다시 계산합니다.")}
          </p>
          <TaxFields tax={preview} />
        </>
      )}
      {mutation.error && (
        <p role="alert" className="inboxError">
          {t(mutation.error)}
        </p>
      )}
      <label className="severanceCheck">
        <input
          type="checkbox"
          checked={reviewed && !blocked}
          disabled={blocked}
          onChange={(event) => setReviewed(event.target.checked)}
        />
        {t("지급일, IRP 이전액과 세액을 확인했습니다.")}
      </label>
      <div className="inboxActions">
        <ActionButton
          primary
          pending={mutation.busy}
          disabled={!ready || !reviewed}
          aria-describedby={blocked ? "severance-settle-blocked" : undefined}
          onClick={() =>
            void mutation.run(async () => {
              await mutation.send(severanceUrl, {
                action: "settle",
                caseId: detail.caseId,
                rowVersion: draft.rowVersion,
                reviewed: true,
                payout: {
                  payoutDate,
                  irpTransfer:
                    irpAmount && irpAmount !== "0"
                      ? { amount: irpAmount, evidenceRef: irpEvidence.trim() }
                      : null,
                },
              });
              refresh();
            })
          }
        >
          {t("퇴직소득세 확정 및 전표 생성")}
        </ActionButton>
        {blocked && (
          <p id="severance-settle-blocked">
            {preview.issues.map((issue) => t(issue.message)).join(" ")}
          </p>
        )}
      </div>
    </section>
  );
}
