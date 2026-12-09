"use client";

import { Fragment } from "react";
import type {
  FinanceAccountType,
  FinanceStatements,
} from "@/packages/contracts/finance";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import { GridLayout, GridPanel } from "@/packages/ui/workspace/Workspace";
import { amount, Table } from "./controls";

const names: Record<FinanceAccountType, string> = {
  ASSET: "자산",
  LIABILITY: "부채",
  EQUITY: "자본 계정",
  INCOME: "수익",
  EXPENSE: "비용",
};

export function FinancialStatements({
  data,
  from,
  to,
}: {
  data: FinanceStatements;
  from: string;
  to: string;
}) {
  const { t } = useLanguage();
  function rows(types: FinanceAccountType[]) {
    return types.map((type) => (
      <Fragment key={type}>
        {data.groups[type].accounts.map((row) => (
          <tr key={row.id}>
            <th scope="row">
              {row.code} {row.name}
            </th>
            <td className="financeAmount">{amount(row.balance)}</td>
          </tr>
        ))}
        <ReportTotal title={t(names[type])} value={data.groups[type].total} />
      </Fragment>
    ));
  }

  return (
    <>
      <p>{t("단일 원화 장부 기준")}</p>
      <GridLayout>
        <GridPanel title="재무상태표 (원)">
          <p>{formatMessage(t("{0} 현재"), [to])}</p>
          <Table headers={["항목", "기말 잔액"]}>
            {rows(["ASSET", "LIABILITY", "EQUITY"])}
            <ReportTotal title={t("이월손익")} value={data.priorEarnings} />
            <ReportTotal title={t("당기순손익")} value={data.periodEarnings} />
            <ReportTotal title={t("자본 합계")} value={data.totalEquity} />
            <ReportTotal
              title={t("부채 및 자본 합계")}
              value={data.liabilitiesAndEquity}
            />
            <ReportTotal
              title={t("자산과 부채 및 자본의 차이")}
              value={data.difference}
            />
          </Table>
        </GridPanel>
        <GridPanel title="손익계산서 (원)">
          <p>
            {from} ~ {to}
          </p>
          <Table headers={["항목", "기간 금액"]}>
            {rows(["INCOME", "EXPENSE"])}
            <ReportTotal title={t("당기순손익")} value={data.periodEarnings} />
          </Table>
        </GridPanel>
      </GridLayout>
    </>
  );
}

function ReportTotal({ title, value }: { title: string; value: string }) {
  return (
    <tr className="financeTotal">
      <th scope="row">{title}</th>
      <td className="financeAmount">{amount(value)}</td>
    </tr>
  );
}
