import { z } from "zod";
import { financeMoney, type FinanceAccount } from "./finance";
export const assetClassInput = z.strictObject({
  type: z.literal("class"),
  requestId: z.uuid(),
  code: z.string().trim().min(1).max(24),
  name: z.string().trim().min(1).max(100),
  months: z.int().min(1).max(600),
  assetAccount: z.uuid(),
  expenseAccount: z.uuid(),
  accumulatedAccount: z.uuid(),
});
export const assetInput = z.strictObject({
  type: z.literal("acquire"),
  requestId: z.uuid(),
  code: z.string().trim().min(1).max(32),
  name: z.string().trim().min(1).max(120),
  classId: z.uuid(),
  acquired: z.iso.date(),
  available: z.iso.date(),
  cost: financeMoney,
  residual: financeMoney,
  cashAccount: z.uuid(),
});
export const depreciationInput = z.strictObject({
  type: z.literal("depreciate"),
  requestId: z.uuid(),
  assetId: z.uuid(),
  expectedPeriod: z.int().min(1).max(600),
});
export const assetCommand = z.discriminatedUnion("type", [
  assetClassInput,
  assetInput,
  depreciationInput,
]);
export type AssetClass = {
  id: string;
  code: string;
  name: string;
  months: number;
};
export type AssetRow = {
  id: string;
  code: string;
  name: string;
  className: string;
  available: string;
  cost: string;
  residual: string;
  months: number;
  posted: number;
  bookValue: string;
  nextDate: string | null;
  acquisitionJournalId: string;
};
export type AssetCharge = {
  id: string;
  assetId: string;
  period: number;
  date: string;
  amount: string;
  journalId: string | null;
};
export type AssetView = {
  classes: AssetClass[];
  accounts: FinanceAccount[];
  assets: AssetRow[];
  charges: AssetCharge[];
  page: number;
  hasNext: boolean;
  today: string;
};
