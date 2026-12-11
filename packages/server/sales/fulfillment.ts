import type { SalesLine } from "../../contracts/sales";

export function remainingSalesLines(
  source: SalesLine[],
  children: Pick<SalesLine, "itemId" | "quantity">[][],
): SalesLine[] {
  const used = new Map<string, bigint>();
  for (const lines of children) {
    for (const line of lines)
      used.set(
        line.itemId,
        (used.get(line.itemId) ?? 0n) +
          BigInt(line.quantity.replace(/\.0+$/, "")),
      );
  }
  return source.flatMap((line) => {
    const remaining = BigInt(line.quantity) - (used.get(line.itemId) ?? 0n);
    return remaining > 0n ? [{ ...line, quantity: remaining.toString() }] : [];
  });
}
