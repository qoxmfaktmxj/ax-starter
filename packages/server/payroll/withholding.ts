import {
  type WithholdingInputs,
  type WithholdingQuote,
  withholdingQuery,
} from "../../contracts/payroll-withholding";
import { type ExecutionContext } from "../../core/authz";
import { approvalActor } from "../approvals/service";
import { ApiError } from "../auth/context";
import { db } from "../db";
import { requireManager } from "./access";
import table from "./withholding-table.json";

const homeTax = "https://teht.hometax.go.kr/doc/sf/a/a/";
const sourceName = encodeURIComponent("근로소득 간이세액표_");
// Legal table values only (Copyright Act Article 7). Verified XLSX origins, both numeric matrices identical.
const sources = [
  {
    effectiveFrom: "2026-03-01",
    fileVersion: "2026.03.01",
    sourceSha256:
      "7b5acca8405fc40ddcc8524db65f067eb5eff267b5a8c2d1b2fde2c129490346",
    childCredits: [20830n, 45830n, 33330n],
  },
  {
    effectiveFrom: "2024-03-01",
    fileVersion: "2024.03.01",
    sourceSha256:
      "ccb2607de97e64c4828396dec53fb90acf8dd9ed9cf6770d598aa9b83219ca53",
    childCredits: [12500n, 29160n, 25000n],
  },
] as const;

export const withholdingSourceForDate = (payDate: string) =>
  sources.find(({ effectiveFrom }) => effectiveFrom <= payDate);

// [upper inclusive, lower exclusive, fixed addition, marginal basis points].
const aboveTable = [
  [14000000n, 10000000n, 25000n, 3430n],
  [28000000n, 14000000n, 1397000n, 3724n],
  [30000000n, 28000000n, 6610600n, 3920n],
  [45000000n, 30000000n, 7394600n, 4000n],
  [87000000n, 45000000n, 13394600n, 4200n],
  [null, 87000000n, 31034600n, 4500n],
] as const;

export function quoteWithholding(
  payDate: string,
  input: WithholdingInputs,
): WithholdingQuote {
  const source = withholdingSourceForDate(payDate);
  if (!source)
    throw new ApiError(
      422,
      "WITHHOLDING_PERIOD",
      "2024년 3월 1일 이후 지급분만 조회할 수 있습니다.",
    );
  const salary = Number(input.taxableMonthly);
  const row =
    salary > 10000000
      ? table.at(-1)
      : table.find(([lower, upper]) => lower <= salary && salary < upper);
  const capped = Math.min(input.familyCount, 11);
  const tableBasis = BigInt(row?.[capped + 1] ?? 0);
  const excessFamily =
    input.familyCount > 11 && row
      ? BigInt(row[11] - row[12]) * BigInt(input.familyCount - 11)
      : 0n;
  const marginal =
    salary > 10000000
      ? aboveTable.find(([upper]) => upper === null || BigInt(salary) <= upper)
      : undefined;
  const addition = marginal
    ? marginal[2] * 10000n + (BigInt(salary) - marginal[1]) * marginal[3]
    : 0n;
  const unroundedBasis = (tableBasis - excessFamily) * 10000n + addition;
  const [one, twoEach, beyond] = source.childCredits;
  const children = input.eligibleChildren;
  const childCredit =
    children === 0
      ? 0n
      : children === 1
        ? one
        : twoEach + BigInt(children - 2) * beyond;
  const afterCredit = unroundedBasis - childCredit * 10000n;
  const adjustedTax =
    afterCredit > 0n
      ? ((afterCredit * BigInt(input.rate)) / 10000000n) * 10n
      : 0n;
  return {
    payDate,
    rate: input.rate,
    basisTax: (unroundedBasis > 0n ? unroundedBasis / 10000n : 0n).toString(),
    childCredit: childCredit.toString(),
    adjustedTax: adjustedTax.toString(),
    incomeTax: (adjustedTax < 1000n ? 0n : adjustedTax).toString(),
    effectiveFrom: source.effectiveFrom,
    sourceSha256: source.sourceSha256,
    sourceUrl: homeTax + sourceName + source.fileVersion + ".xlsx",
  };
}

export async function readWithholdingQuote(
  ctx: ExecutionContext,
  input: unknown,
) {
  const parsed = withholdingQuery.safeParse(input);
  if (!parsed.success)
    throw new ApiError(
      422,
      "VALIDATION",
      "지급일, 과세 월급, 공제대상가족과 자녀 수를 확인하세요.",
    );
  return db.transaction(async (tx) => {
    requireManager(ctx, await approvalActor(tx, ctx));
    return quoteWithholding(parsed.data.payDate, parsed.data.inputs);
  });
}
