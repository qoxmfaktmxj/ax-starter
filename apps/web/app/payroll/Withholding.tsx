"use client";

import { useState } from "react";
import {
  withholdingQuery,
  type WithholdingEvidence,
  type WithholdingInputs,
  type WithholdingQuote,
} from "@/packages/contracts/payroll-withholding";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
import { postJson } from "../approvals/client";
import { usePurchaseExpiry } from "../purchasing/PurchaseNavigation";
import { useMutation } from "../purchasing/Workspace";
import { businessTimeZone } from "@/packages/core/time-zone";

export const withholdingSourceLabel = "국세청 근로소득 간이세액표";
const today = () =>
  new Intl.DateTimeFormat("sv-SE", {
    timeZone: businessTimeZone,
    dateStyle: "short",
  }).format(new Date());
const digits = /^(?:0|[1-9]\d*)$/;

export function WithholdingSource({
  evidence,
}: {
  evidence: Pick<
    WithholdingEvidence,
    "effectiveFrom" | "sourceSha256" | "sourceUrl"
  >;
}) {
  const { t } = useLanguage();
  return (
    <p className="payrollWithholdingSource">
      {t(withholdingSourceLabel)} / {evidence.effectiveFrom} /{" "}
      <a href={evidence.sourceUrl} target="_blank" rel="noreferrer">
        {t("공식 세액표 XLSX")}
      </a>
      <small>SHA-256 {evidence.sourceSha256}</small>
    </p>
  );
}

export function WithholdingLookup({
  fixedPayDate,
  onApply,
  applyDisabled,
}: {
  fixedPayDate?: string;
  onApply?: (quote: WithholdingQuote, input: WithholdingInputs) => void;
  applyDisabled?: boolean;
}) {
  const { t, dateFormat } = useLanguage();
  const expiry = usePurchaseExpiry();
  const mutation = useMutation();
  const [date, setDate] = useState(today);
  const [salary, setSalary] = useState("");
  const [family, setFamily] = useState("1");
  const [children, setChildren] = useState("0");
  const [rate, setRate] = useState<80 | 100 | 120>(100);
  const [regular, setRegular] = useState(false);
  const [result, setResult] = useState<{
    key: string;
    quote: WithholdingQuote;
    inputs: WithholdingInputs;
  }>();
  const payDate = fixedPayDate ?? date;
  const query = withholdingQuery.safeParse({
    payDate,
    inputs: {
      taxableMonthly: salary,
      familyCount: digits.test(family) ? Number(family) : NaN,
      eligibleChildren: digits.test(children) ? Number(children) : NaN,
      rate,
      regularResidentMain: regular,
    },
  });
  const key = query.success ? JSON.stringify(query.data) : "";
  const shown = key === result?.key ? result : undefined;
  const locale = dateFormat.resolvedOptions().locale;
  const raw = (value: string) => BigInt(value).toLocaleString(locale);
  function lookup() {
    if (!query.success) return;
    const data = query.data;
    void mutation.run(async () => {
      const quote = await postJson<WithholdingQuote>(
        "/api/payroll/withholding",
        data,
        expiry,
      );
      setResult({ key, quote, inputs: data.inputs });
    });
  }
  return (
    <div className="payrollWithholding">
      <p>
        {t(
          "거주자의 주된 근무지 정기급여를 조회합니다. 상여, 일용근로, 종된 근무지와 감면 대상은 별도로 확인하세요.",
        )}
      </p>
      <p>
        {t("지방소득세, 보험료, 의제지급과 분할 지급은 별도로 확인하세요.")}
      </p>
      <div className="payrollWithholdingFields">
        {fixedPayDate === undefined ? (
          <TextField
            label="지급일"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        ) : (
          <p>
            {t("지급일")} {payDate || t("급여 지급일을 먼저 입력하세요.")}
          </p>
        )}
        <TextField
          label="과세 월급(원)"
          hint="간이세액표 적용 기준액입니다. 비과세 및 제외 대상 학자금을 뺀 금액을 입력하세요."
          value={salary}
          inputMode="numeric"
          error={
            salary && !digits.test(salary)
              ? "금액과 인원은 정수로 입력하세요."
              : undefined
          }
          onChange={(e) => setSalary(e.target.value)}
        />
        <TextField
          label="공제대상가족 수"
          hint="본인을 포함한 공제대상가족 수를 입력하세요."
          value={family}
          inputMode="numeric"
          error={
            family && !digits.test(family)
              ? "금액과 인원은 정수로 입력하세요."
              : undefined
          }
          onChange={(e) => setFamily(e.target.value)}
        />
        <TextField
          label="적격 자녀 수"
          hint="공제대상가족 중 8세 이상 20세 이하의 자녀를 입력하세요."
          value={children}
          inputMode="numeric"
          error={
            children &&
            (!digits.test(children) || Number(children) >= Number(family))
              ? "적격 자녀 수는 본인을 포함한 공제대상가족 수보다 작아야 합니다."
              : undefined
          }
          onChange={(e) => setChildren(e.target.value)}
        />
        <label>
          {t("원천징수 비율")}
          <select
            value={rate}
            onChange={(e) => setRate(Number(e.target.value) as 80 | 100 | 120)}
          >
            {[80, 100, 120].map((value) => (
              <option value={value} key={value}>
                {value}%
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="payrollCheck">
        <input
          type="checkbox"
          checked={regular}
          onChange={(e) => setRegular(e.target.checked)}
        />
        {t(
          "거주자의 주된 근무지 정기급여이며 별도 감면이 없음을 확인했습니다.",
        )}
      </label>
      <div className="inboxActions">
        <ActionButton
          primary
          onClick={lookup}
          disabled={!query.success}
          pending={mutation.busy}
        >
          {t("간이세액 조회")}
        </ActionButton>
      </div>
      {mutation.error && (
        <p role="alert" className="inboxError">
          {t(mutation.error)}
        </p>
      )}
      {shown && (
        <>
          <dl className="payrollFacts">
            <div>
              <dt>{t("세액표 기준액(원)")}</dt>
              <dd>{raw(shown.quote.basisTax)}</dd>
            </div>
            <div>
              <dt>{t("자녀 공제액(원)")}</dt>
              <dd>{raw(shown.quote.childCredit)}</dd>
            </div>
            <div>
              <dt>{t("원천징수 소득세(원)")}</dt>
              <dd>{raw(shown.quote.incomeTax)}</dd>
            </div>
          </dl>
          <WithholdingSource evidence={shown.quote} />
          {shown.quote.adjustedTax !== shown.quote.incomeTax && (
            <p>
              {t(
                "조정 후 소득세가 1,000원 미만이어서 소액 부징수를 적용했습니다.",
              )}
            </p>
          )}
          {onApply && (
            <div className="inboxActions">
              <ActionButton
                onClick={() => onApply(shown.quote, shown.inputs)}
                disabled={applyDisabled}
              >
                {t("조회 세액을 급여에 반영")}
              </ActionButton>
            </div>
          )}
        </>
      )}
    </div>
  );
}
