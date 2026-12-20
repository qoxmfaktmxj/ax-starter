"use client";

import { useState, type FormEvent } from "react";
import type { PayrollView } from "@/packages/contracts/payroll";
import type { PayrollWithholding } from "@/packages/contracts/payroll-withholding";
import type { PayrollInsuranceNotice } from "@/packages/contracts/payroll-insurance";
import { RequestFailure, requestJson } from "@/packages/ui/request";
import { useDraftGuard, useSessionExpiry } from "../NavigationGuard";
import { useMutation } from "../PageShell";
import { withholdingSourceLabel } from "./Withholding";
import { endpoint, usePayrollItems } from "./usePayrollItems";

export type ManagementView = Extract<PayrollView, { mode: "manage" }>;
type AmountInput = { id: number; code: string; amount: string; reason: string };

// 사원 한 명의 급여 계산과 확정. 입력 상태, 화면이 쓰는 파생 값, 저장 요청을 함께 둔다.
export function usePayrollRun({
  view,
  month,
  reload,
}: {
  view: ManagementView;
  month: string;
  reload: () => void;
}) {
  const mutation = useMutation();
  const unauthorized = useSessionExpiry();
  const { item, setItem, catalog, itemDirty, saveItem } = usePayrollItems({
    items: view.items,
    employeeNo: view.employeeNo,
    mutation,
  });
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
  useDraftGuard({ dirty: dirty || itemDirty, busy: mutation.busy });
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

  return {
    mutation,
    item,
    setItem,
    catalog,
    itemDirty,
    saveItem,
    payDate,
    basis,
    savedBasis,
    proration,
    prorationAmount,
    setProrationAmount,
    prorationReference,
    setProrationReference,
    statutoryVerification,
    setStatutoryVerification,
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
    taxCodes,
    insuranceNotices,
    insuranceChoices,
    insurance,
    staleInsurance,
    amounts,
    setAmounts,
    nextId,
    setNextId,
    dirty,
    setDirty,
    acknowledged,
    setAcknowledged,
    enabledItems,
    manualItems,
    statutoryItems,
    withholdingItems,
    needsManualEvidence,
    current,
    finalized,
    displayedSalary,
    staleSalary,
    salaryReady,
    employeeNo,
    insuranceEnabled,
    selectionInvalid,
    refreshNotices,
    chooseInsurance,
    calculate,
    changePayDate,
    finalize,
    changeLine,
  };
}
export type PayrollRun = ReturnType<typeof usePayrollRun>;
