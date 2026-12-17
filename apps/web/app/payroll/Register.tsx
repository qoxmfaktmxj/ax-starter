"use client";

import { useState } from "react";
import type {
  PayrollRegister,
  PayrollRegisterRow,
} from "@/packages/contracts/payroll";
import {
  useLanguage,
  formatMessage,
} from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  SearchPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { CheckboxField } from "@/packages/ui/workspace/CheckboxField";
import { SelectField } from "@/packages/ui/workspace/SelectField";
import { useRemote } from "@/packages/ui/request";
import {
  useDraftGuard,
  useSessionExpiry,
  useGuardedNavigation,
} from "../NavigationGuard";
import { FetchState, useMutation } from "../PageShell";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import { Statement, currentMonth } from "./Statement";
import { Payout } from "./Payout";
import { RegimeBasis } from "./RegimeBasis";
import { WithholdingSource } from "./Withholding";

type EmployeeLookup = { month: string; employeeNo: string };
const totals = [
  ["gross", "지급 합계"],
  ["deductions", "공제 합계"],
  ["net", "실지급액"],
] as const;
const labels: Record<PayrollRegisterRow["status"], string> = {
  blocked: "처리 조건 미충족",
  uncalculated: "계산 전",
  stale: "재계산 필요",
  ready: "검토 대기",
  finalized: "확정",
};

function RegisterResults({
  data,
  openEmployee,
  move,
  refreshed,
}: {
  data: PayrollRegister;
  openEmployee: (input: EmployeeLookup) => void;
  move: (page: number) => void;
  refreshed: (count: number) => void;
}) {
  const { t } = useLanguage();
  const navigate = useGuardedNavigation();
  const mutation = useMutation();
  const [selected, setSelected] = useState<string[]>([]);
  const [payoutOpen, setPayoutOpen] = useState(false);
  const orgName = data.organizations.find((org) => org.id === data.orgId)?.name;
  const error = mutation.error?.match(/^([^/]+) \/ (.+)$/);
  const errorMessage =
    error && data.rows.some((row) => row.employeeNo === error[1])
      ? error[1] + " / " + t(error[2])
      : t(mutation.error);
  useDraftGuard({ dirty: selected.length > 0, busy: mutation.busy });

  if (payoutOpen && data.orgId)
    return (
      <Payout
        orgId={data.orgId}
        month={data.month}
        back={() => setPayoutOpen(false)}
      />
    );

  function finalize() {
    void mutation.run(async () => {
      const rows = data.rows.flatMap((row) =>
        selected.includes(row.employeeNo) &&
        row.status === "ready" &&
        row.statement
          ? [
              {
                employeeNo: row.employeeNo,
                rowVersion: row.statement.rowVersion,
                reviewed: true,
              },
            ]
          : [],
      );
      const result = await mutation.send<{ finalizedIds: string[] }>(
        "/api/payroll",
        {
          action: "finalizeBatch",
          orgId: data.orgId,
          month: data.month,
          rows,
        },
      );
      setSelected([]);
      refreshed(result.finalizedIds.length);
    });
  }

  return (
    <section className="inboxPanel" aria-label={t("월 급여대장")}>
      <div className="inboxActions payrollRegisterTitle">
        <h2>{t("월 급여대장")}</h2>
        <p>
          {data.month} / {orgName}
        </p>
        <ActionButton
          disabled={mutation.busy}
          onClick={() =>
            navigate(() => {
              setSelected([]);
              setPayoutOpen(true);
            })
          }
        >
          {t("급여 지급 대사")}
        </ActionButton>
      </div>
      {data.financeClosed && (
        <p role="status">
          {t("회계 월마감으로 이 귀속월의 급여를 확정할 수 없습니다.")}
        </p>
      )}
      {mutation.error && (
        <p className="inboxError" role="alert">
          {errorMessage}
        </p>
      )}
      {data.rows.length ? (
        <div className="payrollRegisterLedger">
          <div className="payrollRegisterHead" aria-hidden="true">
            <span>
              {t("사원")} / {t("사번")}
            </span>
            <span>{t("처리 상태")}</span>
            <span>{t("근태")}</span>
            {totals.map(([key, label]) => (
              <span key={key} className="payrollRegisterAmount">
                {t(label)} (KRW)
              </span>
            ))}
          </div>
          <ul className="payrollRegisterRows">
            {data.rows.map((row) => (
              <li key={row.employeeNo}>
                <details>
                  <summary>
                    <strong>
                      {row.employeeName} / {row.employeeNo}
                    </strong>
                    <span>
                      {t(
                        selected.includes(row.employeeNo)
                          ? "검토 확인"
                          : labels[row.status],
                      )}
                    </span>
                    <span>
                      {t(row.attendanceClosed ? "근태 마감" : "근태 미마감")}
                    </span>
                    {totals.map(([key, label]) => (
                      <span key={key} className="payrollRegisterAmount">
                        <span className="payrollAmountLabel">
                          {t(label)} (KRW){" "}
                        </span>
                        {row.statement
                          ? formatDecimal(row.statement[key])
                          : "-"}
                      </span>
                    ))}
                  </summary>
                  <div className="payrollRegisterDetail">
                    {row.issue && <p>{t(row.issue)}</p>}
                    {row.statement && (
                      <Statement item={row.statement} management embedded />
                    )}
                    {row.statutoryVerification && (
                      <p>
                        <strong>{t("법정 공제 검증 근거")} </strong>
                        {row.statutoryVerification}
                      </p>
                    )}
                    {row.withholdingEvidence && (
                      <WithholdingSource evidence={row.withholdingEvidence} />
                    )}
                    <RegimeBasis periods={row.workRegimes} />
                    {row.status === "ready" && (
                      <CheckboxField
                        label="이 사원의 지급/공제 내역을 검토했습니다."
                        checked={selected.includes(row.employeeNo)}
                        disabled={mutation.busy || data.financeClosed}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          setSelected((current) =>
                            checked
                              ? [...current, row.employeeNo]
                              : current.filter((no) => no !== row.employeeNo),
                          );
                        }}
                      />
                    )}
                    {row.status !== "finalized" && (
                      <div className="inboxActions">
                        <ActionButton
                          onClick={() =>
                            navigate(() =>
                              openEmployee({
                                month: data.month,
                                employeeNo: row.employeeNo,
                              }),
                            )
                          }
                        >
                          {t("사원별 급여 열기")}
                        </ActionButton>
                      </div>
                    )}
                  </div>
                </details>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p role="status">{t("조회 조건에 해당하는 사원이 없습니다.")}</p>
      )}
      <div className="inboxActions">
        <ActionButton
          primary
          pending={mutation.busy}
          pendingLabel={t("급여 확정 중")}
          disabled={!selected.length || data.financeClosed}
          onClick={finalize}
        >
          {formatMessage(t("{0}명 급여 일괄 확정"), [selected.length])}
        </ActionButton>
        {data.page > 1 && (
          <ActionButton onClick={() => navigate(() => move(data.page - 1))}>
            {t("이전")}
          </ActionButton>
        )}
        {data.hasNext && (
          <ActionButton onClick={() => navigate(() => move(data.page + 1))}>
            {t("다음")}
          </ActionButton>
        )}
      </div>
    </section>
  );
}

export function Register({
  openEmployee,
}: {
  openEmployee: (input: EmployeeLookup) => void;
}) {
  const { t } = useLanguage();
  const navigate = useGuardedNavigation();
  const unauthorized = useSessionExpiry();
  const [month, setMonth] = useState(currentMonth);
  const [orgId, setOrgId] = useState("");
  const [closedOnly, setClosedOnly] = useState(false);
  const [query, setQuery] = useState(() =>
    new URLSearchParams({ month }).toString(),
  );
  const [finalizedCount, setFinalizedCount] = useState<number | null>(null);
  const view = useRemote<PayrollRegister>(
    "/api/payroll/register?" + query,
    unauthorized,
  );
  const loading = !view.data && !view.error;
  const orgs = view.data?.organizations ?? [];
  const selectedOrg = orgId || (orgs.length === 1 ? orgs[0].id : "");
  return (
    <>
      <SearchPanel
        id="payroll-register-query"
        aria-label={t("월 급여대장 조회 조건")}
        pending={loading}
        onSubmit={(event) => {
          event.preventDefault();
          navigate(() => {
            setFinalizedCount(null);
            const next = new URLSearchParams({
              month,
              orgId: selectedOrg,
              closedOnly: closedOnly ? "1" : "0",
            }).toString();
            if (next === query) view.reload();
            else setQuery(next);
          });
        }}
      >
        <TextField
          label="귀속월"
          type="month"
          required
          value={month}
          onChange={(event) => setMonth(event.target.value)}
        />
        <SelectField
          label="조직"
          options={orgs.map((org) => ({ id: org.id, label: org.name }))}
          value={selectedOrg}
          onChange={setOrgId}
        />
        <CheckboxField
          label="근태 마감 사원만"
          checked={closedOnly}
          onChange={(event) => setClosedOnly(event.target.checked)}
        />
      </SearchPanel>
      {finalizedCount !== null && (
        <p role="status">
          {formatMessage(t("{0}명의 급여를 확정했습니다."), [finalizedCount])}
        </p>
      )}
      {!view.data && <FetchState {...view} />}
      {view.data?.orgId && (
        <RegisterResults
          key={query}
          data={view.data}
          openEmployee={openEmployee}
          move={(page) => {
            const next = new URLSearchParams(query);
            next.set("page", String(page));
            setFinalizedCount(null);
            setQuery(next.toString());
          }}
          refreshed={(count) => {
            setFinalizedCount(count);
            view.reload();
          }}
        />
      )}
    </>
  );
}
