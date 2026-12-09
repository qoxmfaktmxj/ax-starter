import {
  type FinanceAccountType,
  type FinanceStatementGroup,
  type FinanceStatements,
  type FinanceTrialRow,
} from "../../contracts/finance";

function emptyGroup(): FinanceStatementGroup {
  return { accounts: [], total: "0" };
}

export function financeStatements(trial: FinanceTrialRow[]): FinanceStatements {
  const groups = {
    ASSET: emptyGroup(),
    LIABILITY: emptyGroup(),
    EQUITY: emptyGroup(),
    INCOME: emptyGroup(),
    EXPENSE: emptyGroup(),
  };
  const totals: Record<FinanceAccountType, bigint> = {
    ASSET: 0n,
    LIABILITY: 0n,
    EQUITY: 0n,
    INCOME: 0n,
    EXPENSE: 0n,
  };
  let priorEarnings = 0n;
  for (const row of trial) {
    const { id, code, name, type } = row;
    const isPeriodAccount = type === "INCOME" || type === "EXPENSE";
    const debitNormal = type === "ASSET" || type === "EXPENSE";
    const debit = BigInt(isPeriodAccount ? row.debit : row.closingDebit);
    const credit = BigInt(isPeriodAccount ? row.credit : row.closingCredit);
    const balance = debitNormal ? debit - credit : credit - debit;
    if (isPeriodAccount)
      priorEarnings += BigInt(row.openingCredit) - BigInt(row.openingDebit);
    if (balance !== 0n)
      groups[type].accounts.push({
        id,
        code,
        name,
        balance: balance.toString(),
      });
    totals[type] += balance;
  }
  for (const type of Object.keys(groups) as FinanceAccountType[])
    groups[type].total = totals[type].toString();

  const periodEarnings = totals.INCOME - totals.EXPENSE;
  const totalEquity = totals.EQUITY + priorEarnings + periodEarnings;
  const liabilitiesAndEquity = totals.LIABILITY + totalEquity;
  return {
    groups,
    priorEarnings: priorEarnings.toString(),
    periodEarnings: periodEarnings.toString(),
    totalEquity: totalEquity.toString(),
    liabilitiesAndEquity: liabilitiesAndEquity.toString(),
    difference: (totals.ASSET - liabilitiesAndEquity).toString(),
  };
}
