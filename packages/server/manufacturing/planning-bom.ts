import Decimal from "decimal.js";
import type { ManufacturingBom } from "../../contracts/manufacturing";
import type {
  MaterialNeed,
  PlanCalculation,
  ProductNeed,
  SubassemblyChoice,
  SubassemblyNeed,
} from "../../contracts/manufacturing-planning";
import { ApiError } from "../auth/context";

export const Qty = Decimal.clone({ precision: 40 });
const invalid = (message: string) =>
  new ApiError(400, "INVALID_PRODUCTION_PLAN", message);

export function addQuantity(
  rows: Map<string, Decimal>,
  key: string,
  quantity: Decimal.Value,
) {
  rows.set(key, quantityAt(rows, key).plus(quantity));
}
export function quantityAt(rows: Map<string, Decimal>, key: string) {
  return rows.get(key) ?? new Qty(0);
}

export type PlanProduct = {
  bom: ManufacturingBom;
  quantity: string;
  routingId?: string;
};
type Work = {
  bomId: string;
  routingId?: string;
  targetId: string;
  quantity: string;
};
type Balance = {
  onHand: Decimal;
  incoming: Decimal;
  committed: Decimal;
  available: Decimal;
};

function buildGraph(
  products: PlanProduct[],
  catalog: ManufacturingBom[],
  selected: SubassemblyChoice[],
  ignoreUnusedSubassemblies: boolean,
) {
  const byItem = new Map<string, ManufacturingBom[]>();
  const byId = new Map(catalog.map((bom) => [bom.id, bom]));
  for (const bom of catalog) {
    const list = byItem.get(bom.productId);
    if (list) list.push(bom);
    else byItem.set(bom.productId, [bom]);
  }
  const chosen = new Map(products.map(({ bom }) => [bom.productId, bom]));
  for (const { itemId, bomId } of selected) {
    const bom = byId.get(bomId);
    if (!bom || bom.productId !== itemId || chosen.has(itemId))
      throw invalid("반제품마다 해당 품목의 BOM을 하나만 선택하세요.");
    chosen.set(itemId, bom);
  }

  const graph = new Map<string, ManufacturingBom | undefined>();
  const frontier = products.map(({ bom }) => bom.productId);
  const incomingEdges = new Map<string, number>();
  for (const itemId of frontier) {
    if (graph.has(itemId)) continue;
    const options = byItem.get(itemId) ?? [];
    const bom =
      chosen.get(itemId) ?? (options.length === 1 ? options[0] : undefined);
    if (!bom && options.length > 1)
      throw invalid("BOM이 여러 개인 반제품의 BOM을 선택하세요.");
    graph.set(itemId, bom);
    for (const { itemId: child } of bom?.materials ?? []) {
      frontier.push(child);
      incomingEdges.set(child, (incomingEdges.get(child) ?? 0) + 1);
    }
  }
  if (
    !ignoreUnusedSubassemblies &&
    selected.some(({ itemId }) => !graph.has(itemId))
  )
    throw invalid("계획에 포함된 반제품의 BOM을 선택하세요.");

  // Aggregate every parent's requirement before expanding a shared child.
  const ordered = [...graph.keys()].filter(
    (itemId) => !incomingEdges.has(itemId),
  );
  for (const itemId of ordered) {
    for (const { itemId: child } of graph.get(itemId)?.materials ?? []) {
      const remaining = (incomingEdges.get(child) ?? 0) - 1;
      incomingEdges.set(child, remaining);
      if (remaining === 0) ordered.push(child);
    }
  }
  if (ordered.length !== graph.size)
    throw invalid("BOM에 순환 참조가 있습니다. 구성 품목을 확인하세요.");
  return { graph, ordered };
}

function projectedRow(balance: Balance) {
  return {
    onHand: balance.onHand.toFixed(),
    incoming: balance.incoming.toFixed(),
    committed: balance.committed.toFixed(),
  };
}

export function expandPlanning(
  selected: PlanProduct[],
  catalog: ManufacturingBom[],
  subassemblyChoices: SubassemblyChoice[],
  sourceId: string,
  targetId: string,
  amounts: (warehouseId: string, itemId: string) => Balance,
  reserve: (warehouseId: string, itemId: string, quantity: string) => void,
  ignoreUnusedSubassemblies = false,
): { calculation: PlanCalculation; work: Work[] } {
  const { graph, ordered } = buildGraph(
    selected,
    catalog,
    subassemblyChoices,
    ignoreUnusedSubassemblies,
  );
  const root = new Map<string, ProductNeed>();
  const products = selected.map(({ bom, quantity, routingId }) => {
    const balance = amounts(targetId, bom.productId);
    const product = {
      itemId: bom.productId,
      bomId: bom.id,
      ...(routingId ? { routingId } : {}),
      demand: new Qty(quantity).toFixed(),
      ...projectedRow(balance),
      toProduce: Qty.max(
        0,
        new Qty(quantity).minus(balance.available),
      ).toFixed(),
    };
    reserve(targetId, bom.productId, product.demand);
    root.set(bom.productId, product);
    return product;
  });

  const required = new Map<string, Decimal>();
  const subassemblies: SubassemblyNeed[] = [];
  const materials: MaterialNeed[] = [];
  const workByItem = new Map<string, Work[]>();
  for (const itemId of ordered) {
    const bom = graph.get(itemId);
    const product = root.get(itemId);
    const needed = quantityAt(required, itemId);
    let childQty = new Qty(0);
    if (needed.gt(0)) {
      const balance = amounts(sourceId, itemId);
      childQty = Qty.max(0, needed.minus(balance.available));
      const row = {
        itemId,
        ...projectedRow(balance),
        required: needed.toFixed(),
        shortage: childQty.toFixed(),
      };
      if (bom)
        subassemblies.push({
          ...row,
          bomId: bom.id,
          toProduce: childQty.toFixed(),
        });
      else materials.push(row);
    }
    if (!bom) continue;
    const bomId = bom.id;
    const rootQty = new Qty(product?.toProduce ?? 0);
    const total = rootQty.plus(childQty);
    if (total.isZero()) continue;
    const work: Work[] = [];
    const routing = product?.routingId ? { routingId: product.routingId } : {};
    function append(warehouseId: string, quantity: Decimal) {
      if (quantity.isZero()) return;
      if (quantity.gte("1000000000000000000"))
        throw invalid("작업지시 수량의 정수부는 18자리 이하여야 합니다.");
      work.push({
        bomId,
        ...routing,
        targetId: warehouseId,
        quantity: quantity.toFixed(),
      });
    }
    if (sourceId === targetId) append(targetId, total);
    else {
      append(sourceId, childQty);
      append(targetId, rootQty);
    }
    workByItem.set(itemId, work);
    for (const material of bom.materials) {
      const amount = total.times(material.quantity);
      if (amount.decimalPlaces() > 6)
        throw invalid("BOM 전개 수량이 소수점 여섯 자리를 초과합니다.");
      addQuantity(required, material.itemId, amount);
    }
  }

  materials.sort((a, b) => a.itemId.localeCompare(b.itemId));
  // Job cards and postings remain unchanged. Earlier work replenishes the material warehouse.
  const work = (
    subassemblies.length > 0
      ? ordered.reverse()
      : products.map(({ itemId }) => itemId)
  ).flatMap((itemId) => workByItem.get(itemId) ?? []);
  return {
    calculation: {
      products,
      materials,
      ...(subassemblies.length > 0 ? { subassemblies } : {}),
    },
    work,
  };
}
