import { expect, it } from "vitest";
import type {
  FinanceAccountType,
  FinanceTrialRow,
} from "../../packages/contracts/finance";
import { financeStatements } from "../../packages/server/finance/statements";

function row(
  code: string,
  type: FinanceAccountType,
  opening: number,
  debit: number,
  credit: number,
): FinanceTrialRow {
  const closing = opening + debit - credit;
  return {
    id: code,
    code,
    name: code,
    type,
    openingDebit: String(Math.max(opening, 0)),
    openingCredit: String(Math.max(-opening, 0)),
    debit: String(debit),
    credit: String(credit),
    closingDebit: String(Math.max(closing, 0)),
    closingCredit: String(Math.max(-closing, 0)),
  };
}

it("reconciles past and current earnings, including debit and credit contra balances", () => {
  const data = financeStatements([
    row("1010", "ASSET", 1400, 520, 190),
    row("1080", "ASSET", 0, 0, 40),
    row("2010", "LIABILITY", 0, 0, 200),
    row("2020", "LIABILITY", 0, 10, 0),
    row("3010", "EQUITY", -1000, 0, 0),
    row("3020", "EQUITY", 0, 50, 0),
    row("4010", "INCOME", -500, 0, 300),
    row("4020", "INCOME", 0, 30, 0),
    row("5010", "EXPENSE", 100, 140, 0),
    row("5020", "EXPENSE", 0, 0, 20),
  ]);
  expect(data.groups.ASSET.total).toBe("1690");
  expect(data.groups.LIABILITY.total).toBe("190");
  expect(data.groups.LIABILITY.accounts).toContainEqual(
    expect.objectContaining({ code: "2020", balance: "-10" }),
  );
  expect(data.groups.EQUITY.total).toBe("950");
  expect(data.groups.EQUITY.accounts).toContainEqual(
    expect.objectContaining({ code: "3020", balance: "-50" }),
  );
  expect(data.groups.INCOME.total).toBe("270");
  expect(data.groups.EXPENSE.total).toBe("120");
  expect(data.priorEarnings).toBe("400");
  expect(data.periodEarnings).toBe("150");
  expect(data.totalEquity).toBe("1500");
  expect(data.liabilitiesAndEquity).toBe("1690");
  expect(data.difference).toBe("0");
});

it("retains zero group totals and carries prior losses into equity without period movements", () => {
  const blank = financeStatements([]);
  expect(
    Object.values(blank.groups).every(
      (group) => group.total === "0" && group.accounts.length === 0,
    ),
  ).toBe(true);
  const carried = financeStatements([
    row("1010", "ASSET", 80, 20, 20),
    row("1050", "ASSET", 0, 4, 4),
    row("3010", "EQUITY", -100, 0, 0),
    row("5010", "EXPENSE", 20, 0, 0),
  ]);
  expect(carried.groups.ASSET.accounts.map(({ code }) => code)).toEqual([
    "1010",
  ]);
  expect(carried.groups.EXPENSE).toEqual({ accounts: [], total: "0" });
  expect(carried.priorEarnings).toBe("-20");
  expect(carried.periodEarnings).toBe("0");
  expect(carried.totalEquity).toBe("80");
  expect(carried.difference).toBe("0");
});
