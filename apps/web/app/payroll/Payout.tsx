"use client";

import { useState } from "react";
import type {
  PayrollPayout,
  PayrollPayoutRow,
} from "@/packages/contracts/payroll";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import { usePurchaseExpiry } from "../purchasing/PurchaseNavigation";
import { FetchState, useMutation } from "../purchasing/Workspace";

const reconciliation: Record<PayrollPayoutRow["reconciliation"], string> = {
  matched: "일치",
  unposted: "미전기",
  mismatch: "전표 차이",
};

export function Payout({
  orgId,
  month,
  back,
}: {
  orgId: string;
  month: string;
  back: () => void;
}) {
  const { t, dateFormat } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const [page, setPage] = useState(1);
  const view = useRemote<PayrollPayout>(
    "/api/payroll/payout?" +
      new URLSearchParams({ orgId, month, page: String(page) }),
    unauthorized,
  );
  const mutation = useMutation();
  const report = view.data;
  const locale = dateFormat.resolvedOptions().locale;
  const number = (value: string) => BigInt(value).toLocaleString(locale);
  const download = () => {
    if (!report?.mayDownload) return;
    void mutation.run(async () => {
      const query = new URLSearchParams({
        orgId,
        month,
        version: report.version,
      });
      const response = await fetch("/api/payroll/payout/content?" + query, {
        cache: "no-store",
      });
      if (response.status === 401) unauthorized();
      if (!response.ok) {
        const problem = await response.json().catch(() => ({}));
        throw new Error(
          problem.message ?? "지급 대사표를 내려받지 못했습니다.",
        );
      }
      const file = await response.blob();
      const href = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = href;
      link.download = "payroll-reconciliation-" + month + ".xlsx";
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(href), 1000);
    });
  };
  return (
    <section className="inboxPanel" aria-label={t("급여 지급 대사")}>
      <h2>{t("급여 지급 대사")}</h2>
      <div className="inboxActions">
        <ActionButton onClick={back} disabled={mutation.busy}>
          {t("월 급여대장으로")}
        </ActionButton>
        <ActionButton
          onClick={() => {
            mutation.setError("");
            view.reload();
          }}
          disabled={mutation.busy || (!report && !view.error)}
        >
          {t("새로고침")}
        </ActionButton>
        <ActionButton
          primary
          onClick={download}
          disabled={!report?.mayDownload}
          pending={mutation.busy}
        >
          {t("지급 대사표 다운로드")}
        </ActionButton>
      </div>
      {mutation.error && (
        <p role="alert" className="inboxError">
          {t(mutation.error)}
        </p>
      )}
      {!report ? (
        <FetchState {...view} />
      ) : (
        <>
          <p>
            {report.month} / {report.organization.name} /{" "}
            {t("은행 이체 전 확인 자료")}
          </p>
          <dl className="payrollFacts">
            <div>
              <dt>{t("확정 인원")}</dt>
              <dd>{report.totals.count}</dd>
            </div>
            <div>
              <dt>{t("실지급 예정액 합계(원)")}</dt>
              <dd>{number(report.totals.net)}</dd>
            </div>
            <div>
              <dt>{t("전표 미지급급여 합계(원)")}</dt>
              <dd>{number(report.totals.ledgerPayable)}</dd>
            </div>
            <div>
              <dt>{t("대사 차이 건수")}</dt>
              <dd>{report.totals.unmatched}</dd>
            </div>
          </dl>
          {report.totals.unmatched > 0 && (
            <p role="status">
              {t("급여 전표 차이를 해결한 뒤 다운로드하세요.")}
            </p>
          )}
          {report.totals.count > 0 &&
            report.totals.unmatched === 0 &&
            !report.mayDownload && (
              <p role="status">{t("급여 출력 권한을 확인하세요.")}</p>
            )}
          {report.rows.length ? (
            <>
              <div
                className="payrollPayoutTable"
                tabIndex={0}
                role="region"
                aria-label={t("사원별 지급 대사")}
              >
                <table>
                  <thead>
                    <tr>
                      <th scope="col">{t("사원")}</th>
                      <th scope="col">{t("지급 예정일")}</th>
                      <th scope="col">{t("실지급 예정액(원)")}</th>
                      <th scope="col">{t("급여 전표 번호")}</th>
                      <th scope="col">{t("전표 미지급급여(원)")}</th>
                      <th scope="col">{t("대사 결과")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.rows.map((row) => (
                      <tr key={row.employeeNo}>
                        <th scope="row">
                          {row.employeeName} / {row.employeeNo}
                        </th>
                        <td>{row.payDate}</td>
                        <td className="payrollPayoutAmount">
                          {number(row.net)}
                        </td>
                        <td>{row.journalNo ?? "-"}</td>
                        <td className="payrollPayoutAmount">
                          {row.ledgerPayable === null
                            ? "-"
                            : number(row.ledgerPayable)}
                        </td>
                        <td>{t(reconciliation[row.reconciliation])}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <p role="status">{t("확정된 급여가 없습니다.")}</p>
          )}
          {(page > 1 || report.hasNext) && (
            <div className="inboxActions">
              <ActionButton
                disabled={page === 1 || mutation.busy}
                onClick={() => setPage(page - 1)}
              >
                {t("이전")}
              </ActionButton>
              <ActionButton
                disabled={!report.hasNext || mutation.busy}
                onClick={() => setPage(page + 1)}
              >
                {t("다음")}
              </ActionButton>
            </div>
          )}
        </>
      )}
    </section>
  );
}
