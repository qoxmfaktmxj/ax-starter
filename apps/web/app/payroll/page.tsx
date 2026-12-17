"use client";

import { useState } from "react";
import type { PayrollView } from "@/packages/contracts/payroll";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  SearchPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "@/packages/ui/request";
import { useSessionExpiry, useGuardedNavigation } from "../NavigationGuard";
import { FetchState, PageShell } from "../PageShell";
import { useWorkspaceUser } from "../useWorkspaceUser";
import { Statement, currentMonth } from "./Statement";
import { Register } from "./Register";
import { WithholdingLookup } from "./Withholding";
import { SocialInsuranceEstimatePanel } from "./SocialInsurance";
import { TaxProfileFacts } from "./TaxProfile";
import { Management } from "./Management";
import { endpoint } from "./usePayrollItems";
import "./payroll.css";

function Payroll({
  mode,
  initial,
}: {
  mode: "manage" | "self";
  initial?: { employeeNo: string; month: string };
}) {
  const { t } = useLanguage();
  const navigate = useGuardedNavigation();
  const unauthorized = useSessionExpiry();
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
  const navigate = useGuardedNavigation();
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
    <PageShell
      ledger
      title="급여"
      currentHref="/payroll"
      permission={manager ? "payroll.manage" : "payroll.self"}
    >
      <PayrollWorkspace manager={manager} self={self} />
    </PageShell>
  );
}
