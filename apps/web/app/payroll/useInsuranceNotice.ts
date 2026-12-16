"use client";

import { useState, type FormEvent } from "react";
import type {
  PayrollInsuranceKind,
  PayrollInsuranceNotice,
} from "@/packages/contracts/payroll-insurance";
import { useDraftGuard } from "../NavigationGuard";
import { useMutation } from "../PageShell";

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

// 사회보험 월 고지의 구분별 편집 초안과 저장 요청.
export function useInsuranceNotice({
  employeeNo,
  month,
  notices,
  refreshNotices,
}: {
  employeeNo: string;
  month: string;
  notices: PayrollInsuranceNotice[];
  refreshNotices: () => Promise<void>;
}) {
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
  useDraftGuard({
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

  return {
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
  };
}
