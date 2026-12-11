"use client";

import { useState, type FormEvent } from "react";
import type {
  PayrollItem,
  PayrollItemKind,
  PayrollView,
} from "@/packages/contracts/payroll";
import type { PayrollWithholding } from "@/packages/contracts/payroll-withholding";
import type { PayrollInsuranceNotice } from "@/packages/contracts/payroll-insurance";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  SearchPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { RequestFailure, requestJson, useRemote } from "../approvals/client";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import {
  FetchState,
  PurchaseShell,
  useMutation,
} from "../purchasing/Workspace";
import { useWorkspaceUser } from "../useWorkspaceUser";
import { Statement, currentMonth, kinds, won } from "./Statement";
import { Register } from "./Register";
import { RegimeBasis } from "./RegimeBasis";
import { SalaryBasisReview, StoredSalaryBasis } from "./SalaryBasis";
import {
  WithholdingLookup,
  WithholdingSource,
  withholdingSourceLabel,
} from "./Withholding";
import {
  InsuranceAmount,
  InsuranceEvidence,
  InsuranceNoticeEditor,
  insuranceNames,
  SocialInsuranceEstimatePanel,
} from "./SocialInsurance";
import { TaxProfileFacts } from "./TaxProfile";
import "./payroll.css";

const endpoint = "/api/payroll";
const kindKeys = Object.keys(kinds) as PayrollItemKind[];
const initialItem: PayrollItem = {
  code: "",
  name: "",
  kind: "earning",
  enabled: true,
  rowVersion: 0,
  accountCode: null,
  nonTaxable: null,
};
type ManagementView = Extract<PayrollView, { mode: "manage" }>;
type AmountInput = { id: number; code: string; amount: string; reason: string };

function Management({
  view,
  month,
  reload,
}: {
  view: ManagementView;
  month: string;
  reload: () => void;
}) {
  const { t, dateFormat } = useLanguage();
  const mutation = useMutation();
  const unauthorized = usePurchaseExpiry();
  const [item, setItem] = useState(initialItem);
  const [payDate, setPayDate] = useState(view.statement?.payDate ?? "");
  const basis = view.salaryBasis;
  const savedBasis = view.salaryBasisEvidence;
  const proration = basis?.status === "proration" ? basis : null;
  const reviewedBasis =
    proration &&
    savedBasis?.method === "reviewed-proration" &&
    savedBasis.version === proration.version
      ? savedBasis
      : null;
  const [prorationAmount, setProrationAmount] = useState(
    reviewedBasis?.baseAmount ?? "",
  );
  const [prorationReference, setProrationReference] = useState(
    reviewedBasis?.reference ?? "",
  );
  const [statutoryVerification, setStatutoryVerification] = useState(
    view.withholdingEvidence &&
      view.statutoryVerification === withholdingSourceLabel
      ? ""
      : (view.statutoryVerification ?? ""),
  );
  const [incomeItem, setIncomeItem] = useState(
    view.withholdingEvidence?.itemCode ?? "",
  );
  const savedProfileTax =
    view.withholdingEvidence?.source === "profile" &&
    view.localIncomeTaxEvidence
      ? ({
          source: "profile",
          itemCode: view.withholdingEvidence.itemCode,
          localTaxItemCode: view.localIncomeTaxEvidence.itemCode,
        } as const)
      : undefined;
  const [withholding, setWithholding] = useState<
    PayrollWithholding | undefined
  >(savedProfileTax);
  const [needsTaxChoice, setNeedsTaxChoice] = useState(
    Boolean(view.withholdingEvidence) && !savedProfileTax,
  );
  const [localItem, setLocalItem] = useState(
    view.localIncomeTaxEvidence?.itemCode ?? "",
  );
  const [overrideReason, setOverrideReason] = useState(
    view.withholdingEvidence?.overrideReason ?? "",
  );
  const [profileIncomeItem, setProfileIncomeItem] = useState(
    view.withholdingEvidence?.itemCode ?? "",
  );
  const [profileLocalItem, setProfileLocalItem] = useState(
    view.localIncomeTaxEvidence?.itemCode ?? "",
  );
  const taxCodes = withholding
    ? [withholding.itemCode, withholding.localTaxItemCode].filter(Boolean)
    : [];
  const [insuranceNotices, setInsuranceNotices] = useState(
    view.insuranceNotices ?? [],
  );
  const [insuranceChoices, setInsuranceChoices] = useState<
    Record<string, string>
  >(() =>
    Object.fromEntries(
      (view.insuranceEvidence ?? []).map(({ itemCode, notice }) => [
        notice.id,
        itemCode,
      ]),
    ),
  );
  const insurance = insuranceNotices.flatMap((notice) =>
    insuranceChoices[notice.id]
      ? [{ noticeId: notice.id, itemCode: insuranceChoices[notice.id] }]
      : [],
  );
  const staleInsurance = Boolean(
    view.insuranceEvidence?.some(
      ({ notice }) =>
        !insuranceNotices.some((current) => current.id === notice.id),
    ),
  );
  const [amounts, setAmounts] = useState<AmountInput[]>(() =>
    (view.statement?.amounts ?? [])
      .filter(
        (line) =>
          line.code !== "BASE" &&
          !line.code.startsWith("BENEFIT_") &&
          line.code !== view.withholdingEvidence?.itemCode &&
          line.code !== view.localIncomeTaxEvidence?.itemCode &&
          !view.insuranceEvidence?.some(
            ({ itemCode }) => itemCode === line.code,
          ),
      )
      .map((line, id) => ({
        id,
        code: line.code,
        amount: line.amount,
        reason: line.reason,
      })),
  );
  const [nextId, setNextId] = useState(amounts.length);
  const [dirty, setDirty] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [catalog, setCatalog] = useState(view.items);
  const enabledItems = catalog.filter((i) => i.enabled);
  const manualItems = enabledItems.filter(
    (i) =>
      !taxCodes.includes(i.code) &&
      !insurance.some(({ itemCode }) => itemCode === i.code),
  );
  const statutoryItems = enabledItems.filter(
    (i) => i.kind === "statutoryDeduction",
  );
  const withholdingItems = statutoryItems.filter(
    (i) => !insurance.some(({ itemCode }) => itemCode === i.code),
  );
  const needsManualEvidence =
    (!withholding && !insurance.length) ||
    amounts.some(({ code }) => statutoryItems.some((i) => i.code === code));
  const current = view.statement;
  const savedItem =
    catalog.find((entry) => item.rowVersion && entry.code === item.code) ??
    initialItem;
  const itemDirty =
    item.code !== savedItem.code ||
    item.name !== savedItem.name ||
    item.kind !== savedItem.kind ||
    item.enabled !== savedItem.enabled ||
    (item.accountCode || null) !== (savedItem.accountCode || null) ||
    (item.nonTaxable ?? null) !== (savedItem.nonTaxable ?? null);
  usePurchaseDraft({ dirty: dirty || itemDirty, busy: mutation.busy });
  const finalized = current?.status === "finalized";
  const displayedSalary = finalized
    ? (savedBasis?.baseAmount ??
      current?.amounts.find((line) => line.code === "BASE")?.amount ??
      view.monthlySalary)
    : basis?.status === "single"
      ? basis.suggestedAmount
      : basis
        ? null
        : view.monthlySalary;
  const salaryBlocked = basis?.status === "blocked";
  const staleSalary =
    !finalized &&
    Boolean(
      current &&
      basis &&
      (basis.status === "blocked" ||
        (savedBasis
          ? savedBasis.version !== basis.version
          : basis.status === "proration")),
    );
  const salaryReady = basis
    ? !salaryBlocked &&
      (!proration || Boolean(prorationAmount && prorationReference.trim()))
    : Boolean(view.monthlySalary);
  const employeeNo = view.employeeNo;
  const refresh = {
    employeeNo,
    month,
    rowVersion: current?.rowVersion ?? null,
  };
  const insuranceEnabled = view.insuranceNotices !== undefined;
  const selectionInvalid = insurance.some(
    ({ itemCode }) => !statutoryItems.some((item) => item.code === itemCode),
  );
  async function refreshNotices() {
    const query = new URLSearchParams({ mode: "manage", month, employeeNo });
    const next = await requestJson<ManagementView>(
      endpoint + "?" + query,
      {},
      unauthorized,
    );
    const latest = next.insuranceNotices ?? [];
    const ids = new Set(latest.map((notice) => notice.id));
    if (insurance.some(({ noticeId }) => !ids.has(noticeId))) setDirty(true);
    setInsuranceChoices((previous) =>
      Object.fromEntries(
        Object.entries(previous).filter(([id]) => ids.has(id)),
      ),
    );
    setInsuranceNotices(latest);
    setAcknowledged(false);
  }

  function chooseInsurance(notice: PayrollInsuranceNotice, itemCode: string) {
    setInsuranceChoices({ ...insuranceChoices, [notice.id]: itemCode });
    setAmounts((previous) =>
      previous.filter((line) => line.code !== itemCode || !itemCode),
    );
    setDirty(true);
    setAcknowledged(false);
    mutation.setError("");
  }

  function saveItem(e: FormEvent) {
    e.preventDefault();
    const saved = {
      ...item,
      accountCode: item.accountCode?.trim() || null,
      nonTaxable: item.kind === "earning" ? (item.nonTaxable ?? null) : null,
    };
    void mutation.run(async () => {
      await mutation.send(endpoint, {
        action: "saveItem",
        employeeNo,
        ...saved,
        rowVersion: item.rowVersion || null,
      });
      setCatalog((current) =>
        [
          ...current.filter((entry) => entry.code !== item.code),
          { ...saved, rowVersion: item.rowVersion + 1 },
        ].sort((a, b) => a.code.localeCompare(b.code)),
      );
      setItem(initialItem);
    });
  }
  function calculate(e: FormEvent) {
    e.preventDefault();
    void mutation.run(async () => {
      try {
        await mutation.send(endpoint, {
          action: "calculate",
          ...refresh,
          payDate,
          statutoryVerification,
          withholding,
          ...(insuranceEnabled ? { insurance } : {}),
          ...(basis && basis.status !== "blocked"
            ? { salaryBasisVersion: basis.version }
            : {}),
          ...(proration && {
            salaryProration: {
              version: proration.version,
              amount: prorationAmount,
              reference: prorationReference,
            },
          }),
          amounts: amounts.map(({ code, amount, reason }) => ({
            code,
            amount,
            reason,
          })),
        });
      } catch (error) {
        if (
          error instanceof RequestFailure &&
          error.status === 409 &&
          insuranceEnabled
        )
          await refreshNotices();
        throw error;
      }
      setDirty(false);
      reload();
    });
  }
  function changePayDate(date: string) {
    setPayDate(date);
    if (withholding && "inputs" in withholding) {
      setWithholding(undefined);
      setNeedsTaxChoice(true);
    }
    setDirty(true);
  }
  function finalize() {
    void mutation.run(async () => {
      try {
        await mutation.send(endpoint, {
          action: "finalize",
          ...refresh,
          reviewed: acknowledged,
        });
      } catch (error) {
        if (
          error instanceof RequestFailure &&
          error.status === 409 &&
          insuranceEnabled
        )
          await refreshNotices();
        throw error;
      }
      reload();
    });
  }
  function changeLine(id: number, update: Partial<Omit<AmountInput, "id">>) {
    setDirty(true);
    setAmounts((previous) =>
      previous.map((line) => (line.id === id ? { ...line, ...update } : line)),
    );
  }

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
                    onClick={() =>
                      changePayDate(view.suggestedPayDate!.payDate)
                    }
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
              <section
                className="payrollInsuranceNotice"
                aria-label={t("과세 프로필")}
              >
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
                {view.taxProfile &&
                  withholdingItems.length > 1 &&
                  !withholding && (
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
                            !withholdingItems.some(
                              (i) => i.code === profileIncomeItem,
                            ) ||
                            !withholdingItems.some(
                              (i) => i.code === profileLocalItem,
                            ) ||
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
                          profile.eligibleChildren !==
                            inputs.eligibleChildren ||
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
                          (line) =>
                            line.code !== incomeItem && line.code !== localItem,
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
                    {t(
                      "다시 계산할 때 간이세액을 다시 조회하거나 수기로 입력하세요.",
                    )}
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
              {insuranceEnabled && (
                <section
                  className="payrollInsuranceNotice"
                  aria-label={t("사회보험 고지 적용")}
                >
                  <h3>{t("사회보험 고지 적용")}</h3>
                  {staleInsurance && (
                    <p role="status">
                      {t(
                        "변경된 사회보험 고지를 확인하고 공제 항목을 다시 선택하세요.",
                      )}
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
                            <option value="">
                              {t("급여에 반영하지 않음")}
                            </option>
                            {applied &&
                              !statutoryItems.some(
                                ({ code }) => code === applied,
                              ) && (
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
              )}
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
                      onChange={(e) =>
                        changeLine(line.id, { code: e.target.value })
                      }
                      required
                    >
                      <option value="">{t("항목 선택")}</option>
                      {line.code &&
                        !enabledItems.some(
                          (entry) => entry.code === line.code,
                        ) && (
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
                    onChange={(e) =>
                      changeLine(line.id, { amount: e.target.value })
                    }
                  />
                  <TextField
                    label="산정 근거"
                    required
                    maxLength={200}
                    value={line.reason}
                    onChange={(e) =>
                      changeLine(line.id, { reason: e.target.value })
                    }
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
          <label className="payrollCheck">
            <input
              type="checkbox"
              checked={acknowledged}
              disabled={dirty || staleInsurance || staleSalary || mutation.busy}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />
            {t("지급일, 지급/공제액 및 법정 공제 여부를 확인했습니다.")}
          </label>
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
      <details className="inboxPanel payrollCatalog">
        <summary>{t("지급/공제 항목 관리")}</summary>
        {catalog.length > 0 && (
          <ul className="payrollCatalogList">
            {catalog.map((entry) => (
              <li key={entry.code}>
                <span>
                  {entry.name} / {entry.code} / {t(kinds[entry.kind])} /{" "}
                  {t(entry.enabled ? "사용" : "사용 중지")} /{" "}
                  {entry.accountCode
                    ? t("계정") + " " + entry.accountCode
                    : t("기본 계정")}
                  {entry.nonTaxable === "MEAL" && <> / {t("식대 비과세")}</>}
                </span>
                <ActionButton
                  aria-label={entry.name + " " + t("수정")}
                  onClick={() => setItem(entry)}
                  disabled={mutation.busy || itemDirty}
                >
                  {t("수정")}
                </ActionButton>
              </li>
            ))}
          </ul>
        )}
        <form className="payrollForm" onSubmit={saveItem}>
          <fieldset disabled={mutation.busy}>
            <legend>{t(item.rowVersion ? "항목 수정" : "새 항목 등록")}</legend>
            <div className="payrollFormRow">
              <TextField
                label="항목 코드"
                required
                pattern="[A-Z][A-Z0-9_]{1,23}"
                maxLength={24}
                readOnly={Boolean(item.rowVersion)}
                value={item.code}
                onChange={(e) =>
                  setItem({ ...item, code: e.target.value.toUpperCase() })
                }
              />
              <TextField
                label="항목 이름"
                required
                maxLength={60}
                value={item.name}
                onChange={(e) => setItem({ ...item, name: e.target.value })}
              />
              <label>
                {t("항목 구분")}
                <select
                  value={item.kind}
                  onChange={(e) =>
                    setItem({
                      ...item,
                      kind: e.target.value as PayrollItemKind,
                    })
                  }
                >
                  {kindKeys.map((kind) => (
                    <option key={kind} value={kind}>
                      {t(kinds[kind])}
                    </option>
                  ))}
                </select>
              </label>
              <TextField
                label="전기 계정 코드"
                hint="비우면 지급은 급여(5100), 공제는 예수금(2300), 지방소득세는 2310 계정을 씁니다."
                pattern="[0-9]{3,12}"
                maxLength={12}
                inputMode="numeric"
                value={item.accountCode ?? ""}
                onChange={(e) =>
                  setItem({ ...item, accountCode: e.target.value || null })
                }
              />
              <label>
                {t("비과세 구분")}
                <select
                  value={item.kind === "earning" ? (item.nonTaxable ?? "") : ""}
                  disabled={item.kind !== "earning"}
                  onChange={(e) =>
                    setItem({
                      ...item,
                      nonTaxable: e.target.value === "MEAL" ? "MEAL" : null,
                    })
                  }
                >
                  <option value="">{t("과세")}</option>
                  <option value="MEAL">{t("식대 비과세")}</option>
                </select>
              </label>
              <label className="payrollCheck">
                <input
                  type="checkbox"
                  checked={item.enabled}
                  onChange={(e) =>
                    setItem({ ...item, enabled: e.target.checked })
                  }
                />
                {t("사용")}
              </label>
            </div>
            <div className="inboxActions">
              {(item.rowVersion > 0 || itemDirty) && (
                <ActionButton onClick={() => setItem(initialItem)}>
                  {t("편집 취소")}
                </ActionButton>
              )}
              <ActionButton primary type="submit" pending={mutation.busy}>
                {t("항목 저장")}
              </ActionButton>
            </div>
          </fieldset>
        </form>
      </details>
    </>
  );
}

function Payroll({
  mode,
  initial,
}: {
  mode: "manage" | "self";
  initial?: { employeeNo: string; month: string };
}) {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const unauthorized = usePurchaseExpiry();
  const [month, setMonth] = useState(() => initial?.month ?? currentMonth());
  const [employeeNo, setEmployeeNo] = useState(initial?.employeeNo ?? "");
  const [query, setQuery] = useState<string | null>(() =>
    mode === "manage"
      ? initial
        ? new URLSearchParams({ ...initial, mode }).toString()
        : null
      : new URLSearchParams({ month, mode }).toString(),
  );
  const view = useRemote<PayrollView>(
    query ? endpoint + "?" + query : null,
    unauthorized,
  );
  const loading = query !== null && !view.data && !view.error;
  const queriedMonth = query
    ? (new URLSearchParams(query).get("month") ?? month)
    : month;
  return (
    <>
      <SearchPanel
        aria-label={t("급여 조회 조건")}
        pending={loading}
        onSubmit={(e) => {
          e.preventDefault();
          const next = new URLSearchParams({ month, mode });
          if (mode === "manage") next.set("employeeNo", employeeNo.trim());
          navigate(() => {
            if (next.toString() === query) view.reload();
            else setQuery(next.toString());
          });
        }}
      >
        <TextField
          label="귀속월"
          type="month"
          value={month}
          required
          onChange={(e) => setMonth(e.target.value)}
        />
        {mode === "manage" && (
          <TextField
            label="사번"
            value={employeeNo}
            maxLength={20}
            required
            onChange={(e) => setEmployeeNo(e.target.value)}
          />
        )}
      </SearchPanel>
      {query && !view.data && <FetchState {...view} />}
      {view.data?.mode === "manage" && (
        <Management
          key={query}
          view={view.data}
          month={queriedMonth}
          reload={view.reload}
        />
      )}
      {view.data?.mode === "self" && (
        <section className="inboxPanel" aria-label={t("내 과세 프로필")}>
          <h2>{t("내 과세 프로필")}</h2>
          {view.data.taxProfile ? (
            <TaxProfileFacts profile={view.data.taxProfile} />
          ) : (
            <p role="status">{t("오늘 적용되는 과세 프로필이 없습니다.")}</p>
          )}
        </section>
      )}
      {view.data?.mode === "self" &&
        (view.data.statement ? (
          <Statement item={view.data.statement} management={false} />
        ) : (
          <p className="inboxPanel" role="status">
            {t("선택한 월에 확정된 급여명세서가 없습니다.")}
          </p>
        ))}
    </>
  );
}

function PayrollWorkspace({
  manager,
  self,
}: {
  manager: boolean;
  self: boolean;
}) {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const [selected, setSelected] = useState<
    "manage" | "self" | "register" | "withholding" | "insurance"
  >("manage");
  const [initial, setInitial] = useState<{
    employeeNo: string;
    month: string;
  }>();
  const mode = manager ? selected : "self";
  return (
    <>
      {manager && (
        <div
          className="inboxActions"
          role="group"
          aria-label={t("급여 업무 선택")}
        >
          <ActionButton
            aria-pressed={mode === "withholding"}
            primary={mode === "withholding"}
            onClick={() => {
              if (mode !== "withholding")
                navigate(() => setSelected("withholding"));
            }}
          >
            {t("근로소득 간이세액")}
          </ActionButton>
          <ActionButton
            aria-pressed={mode === "insurance"}
            primary={mode === "insurance"}
            onClick={() => {
              if (mode !== "insurance")
                navigate(() => setSelected("insurance"));
            }}
          >
            {t("사회보험 예상액")}
          </ActionButton>
          <ActionButton
            aria-pressed={mode === "manage"}
            primary={mode === "manage"}
            onClick={() => {
              if (mode !== "manage") navigate(() => setSelected("manage"));
            }}
          >
            {t("급여 처리")}
          </ActionButton>
          <ActionButton
            aria-pressed={mode === "register"}
            primary={mode === "register"}
            onClick={() => {
              if (mode !== "register") navigate(() => setSelected("register"));
            }}
          >
            {t("월 급여대장")}
          </ActionButton>
          {self && (
            <ActionButton
              aria-pressed={mode === "self"}
              primary={mode === "self"}
              onClick={() => {
                if (mode !== "self") navigate(() => setSelected("self"));
              }}
            >
              {t("내 급여명세서")}
            </ActionButton>
          )}
        </div>
      )}
      {mode === "withholding" ? (
        <section className="inboxPanel" aria-label={t("근로소득 간이세액")}>
          <h2>{t("근로소득 간이세액")}</h2>
          <WithholdingLookup />
        </section>
      ) : mode === "insurance" ? (
        <SocialInsuranceEstimatePanel />
      ) : mode === "register" ? (
        <Register
          openEmployee={(target) => {
            setInitial(target);
            setSelected("manage");
          }}
        />
      ) : (
        <Payroll
          key={mode}
          mode={mode}
          initial={mode === "manage" ? initial : undefined}
        />
      )}
    </>
  );
}

export default function Page() {
  const { me } = useWorkspaceUser();
  const manager = me?.permissions.includes("payroll.manage") ?? false;
  const self = me?.permissions.includes("payroll.self") ?? false;
  return (
    <PurchaseShell
      title="급여"
      currentHref="/payroll"
      permission={manager ? "payroll.manage" : "payroll.self"}
    >
      <PayrollWorkspace manager={manager} self={self} />
    </PurchaseShell>
  );
}
