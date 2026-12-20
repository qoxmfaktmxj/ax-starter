import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type {
  InventoryLotWorkspace,
  LotOptions,
} from "../../packages/contracts/inventory-lot";
import type { ManufacturingSnapshot } from "../../packages/contracts/manufacturing";
import type { SalesWorkspace } from "../../packages/contracts/sales";
import type { FinanceReports } from "../../packages/contracts/finance";
import type { SubcontractWorkspace } from "../../packages/contracts/subcontract";
import { signInWithPassword } from "./login";

async function post<T>(page: Page, path: string, payload: object): Promise<T> {
  const response = await page.request.post(path, {
    headers: { Origin: new URL(page.url()).origin },
    data: { ...payload, requestId: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

test("개시 잔량, 생산, 외주, 납품의 로트를 연결하고 작은 화면에서 전후방 이력을 확인한다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const made = "2025-04-01";
  const rawCode = "LOT-R-" + suffix;
  const finishedCode = "LOT-F-" + suffix;
  const purchasedLot = "LOT-IN-" + suffix;
  const productionLot = "LOT-P-" + suffix;
  const subcontractLot = "LOT-S-" + suffix;
  const openingLot = "LOT-O-" + suffix;
  await signInWithPassword(page, "production-manager");
  await expect(page).toHaveURL("/");
  const base: ManufacturingSnapshot = await (
    await page.request.get("/api/manufacturing")
  ).json();
  const orgId = base.orgId!;
  const manufacturing = <T>(payload: object) =>
    post<T>(page, "/api/manufacturing", { orgId, ...payload });
  const raw = await manufacturing<{ id: string }>({
    action: "item",
    code: rawCode,
    name: "검사 소재",
    unit: "EA",
  });
  const product = await manufacturing<{ id: string }>({
    action: "item",
    code: finishedCode,
    name: "검사 완성품",
    unit: "EA",
  });
  const source = await manufacturing<{ id: string }>({
    action: "warehouse",
    code: "LOT-W1-" + suffix,
    name: "검사 소재창고",
  });
  const target = await manufacturing<{ id: string }>({
    action: "warehouse",
    code: "LOT-W2-" + suffix,
    name: "검사 완제품창고",
  });
  await manufacturing({
    action: "movement",
    kind: "RECEIPT",
    itemId: raw.id,
    targetId: source.id,
    quantity: "8",
    valuation: base.valuationActive
      ? { unitCost: "30", reference: "가상 입고 원가" }
      : undefined,
  });

  await page.goto("/lot-trace");
  const opening = page.getByRole("region", { name: "품목 로트 추적 개시" });
  await opening
    .getByRole("combobox", { name: "개시 품목" })
    .selectOption(raw.id);
  await opening.getByLabel("개시 근거").fill("가상 실사 " + suffix);
  await expect(opening.getByLabel("개시 수량")).toHaveValue("8");
  await opening.getByLabel("로트 번호", { exact: true }).fill(openingLot);
  await opening.getByLabel("제조일").fill(made);
  await opening
    .getByRole("button", { name: "로트 추적 개시", exact: true })
    .click();
  await expect(
    page.getByText("품목의 로트 추적을 개시했습니다.", { exact: true }),
  ).toBeVisible();
  await opening
    .getByRole("combobox", { name: "개시 품목" })
    .selectOption(product.id);
  await opening.getByLabel("개시 근거").fill("가상 완제품 실사 " + suffix);
  await expect(opening.getByText("현재 재고 잔량이 0입니다.")).toBeVisible();
  await opening
    .getByRole("button", { name: "로트 추적 개시", exact: true })
    .click();
  await expect(
    opening.getByRole("combobox", { name: "개시 품목" }),
  ).toHaveValue("");

  await page.goto("/manufacturing");
  await page
    .getByRole("button", { name: "재고 입출고/이동", exact: true })
    .click();
  const receipt = page.getByRole("group", {
    name: "재고 입출고/이동",
    exact: true,
  });
  await receipt
    .getByRole("combobox", { name: "품목", exact: true })
    .selectOption(raw.id);
  await receipt
    .getByRole("combobox", { name: "도착 창고", exact: true })
    .selectOption(source.id);
  await receipt.getByLabel("수량", { exact: true }).fill("4");
  await receipt.getByLabel("배부 수량", { exact: true }).fill("4");
  await receipt.getByLabel("로트 번호", { exact: true }).fill(purchasedLot);
  await receipt.getByLabel("제조일").fill(made);
  if (base.valuationActive) {
    await receipt.getByLabel("입고 평가 단가(원)").fill("30");
    await receipt.getByLabel("입고 평가 근거").fill("가상 로트 입고");
  }
  await receipt
    .getByRole("button", { name: "재고 입출고/이동", exact: true })
    .click();
  await expect(page.getByText("저장했습니다.", { exact: true })).toBeVisible();

  const { id: bomId } = await manufacturing<{ id: string }>({
    action: "bom",
    code: "LOT-B-" + suffix,
    productId: product.id,
    materials: [{ itemId: raw.id, quantity: "1" }],
  });
  const { id: workOrder } = await manufacturing<{ id: string }>({
    action: "workOrder",
    code: "LOT-WO-" + suffix,
    bomId,
    sourceId: source.id,
    targetId: target.id,
    quantity: "5",
  });
  await page.goto("/manufacturing");
  await page.getByRole("button", { name: "생산", exact: true }).click();
  await page
    .getByRole("button", { name: "생산실적 등록", exact: true })
    .click();
  const production = page.getByRole("group", {
    name: "생산실적 등록",
    exact: true,
  });
  await production
    .getByRole("combobox", { name: "작업지시", exact: true })
    .selectOption(workOrder);
  await production.getByLabel("수량", { exact: true }).fill("5");
  const lotPath = "/api/manufacturing/lots?orgId=" + orgId;
  const lots: InventoryLotWorkspace = await (
    await page.request.get(lotPath)
  ).json();
  const openingId = lots.lots.find(({ code }) => code === openingLot)!.id;
  await production
    .getByRole("group", { name: /검사 소재.*출고 로트/ })
    .getByRole("combobox", { name: "로트 선택 1" })
    .selectOption(openingId);
  await production.getByLabel("배부 수량", { exact: true }).fill("5");
  await production.getByLabel("로트 번호", { exact: true }).fill(productionLot);
  await production.getByLabel("제조일").fill(made);
  await production
    .getByRole("button", { name: "생산실적 등록", exact: true })
    .click();
  await expect(page.getByText("저장했습니다.", { exact: true })).toBeVisible();

  const salesContext = await browser.newContext({ baseURL });
  try {
    const sales = await salesContext.newPage();
    await signInWithPassword(sales, "sales-manager");
    await expect(sales).toHaveURL("/");
    const salesBase: SalesWorkspace = await (
      await sales.request.get("/api/sales")
    ).json();
    expect(salesBase.orgId).toBe(orgId);
    expect((await sales.request.get(lotPath)).status()).toBe(403);
    const salesWrite = <T>(payload: object) =>
      post<T>(sales, "/api/sales", { orgId, ...payload });
    const customer = await salesWrite<{ id: string }>({
      action: "customer",
      code: "LOT-" + suffix,
      name: "가상 로트 고객",
    });
    const opportunity = await salesWrite<{ id: string }>({
      action: "opportunity",
      customerId: customer.id,
      ownerId: salesBase.employees[0].id,
      title: "가상 로트 납품 " + suffix,
    });
    const quotation = await salesWrite<{ id: string }>({
      action: "quotation",
      sourceId: opportunity.id,
      lines: [{ itemId: product.id, quantity: "4", unitPrice: "500" }],
    });
    const order = await salesWrite<{ id: string; number: string }>({
      action: "order",
      sourceId: quotation.id,
    });
    const optionsPath =
      "/api/manufacturing/lots/options?" +
      new URLSearchParams({
        orgId,
        purpose: "sales",
        sourceId: order.id,
        warehouseId: target.id,
      });
    const options: LotOptions = await (
      await sales.request.get(optionsPath)
    ).json();
    expect(options.trackedItemIds).toEqual([product.id]);
    expect(options.lots.map(({ code }) => code)).toEqual([productionLot]);
    expect(
      options.balances.every(({ warehouseId }) => warehouseId === target.id),
    ).toBe(true);
    await sales.setViewportSize({ width: 390, height: 844 });
    await sales.goto("/sales");
    const choose = (number: string) =>
      sales
        .getByRole("region", { name: "판매 문서" })
        .getByRole("gridcell", { name: number, exact: true })
        .click();
    await choose(order.number);
    await sales.getByRole("button", { name: "납품 확정", exact: true }).click();
    const delivery = sales.getByRole("region", {
      name: "납품 확정",
      exact: true,
    });
    await delivery.getByLabel("이번 수량 " + finishedCode).fill("5");
    await expect(
      delivery.getByRole("button", { name: "납품 확정", exact: true }),
    ).toBeDisabled();
    await delivery.getByLabel("이번 수량 " + finishedCode).fill("3");
    await expect(delivery.getByText("이번 공급가액(KRW) 1500")).toBeVisible();
    await delivery
      .getByRole("combobox", { name: "출고 창고", exact: true })
      .selectOption(target.id);
    await delivery
      .getByRole("combobox", { name: "로트 선택 1" })
      .selectOption(options.lots[0].id);
    await expect(delivery.getByLabel("배부 수량")).toHaveValue("3");
    await delivery
      .getByRole("button", { name: "납품 확정", exact: true })
      .click();
    await expect(
      sales.getByRole("status").filter({ hasText: "저장했습니다." }),
    ).toBeVisible();
    const workspace = async (): Promise<SalesWorkspace> =>
      (await sales.request.get("/api/sales")).json();
    const firstDelivery = (await workspace()).documents.find(
      (doc) => doc.kind === "delivery" && doc.sourceNumber === order.number,
    )!;
    await choose(order.number);
    await expect(sales.getByText("기처리량 3 EA / 잔량 1 EA")).toBeVisible();
    await sales.getByRole("button", { name: "납품 확정", exact: true }).click();
    await expect(delivery.getByLabel("이번 수량 " + finishedCode)).toHaveValue(
      "1",
    );
    await delivery
      .getByRole("combobox", { name: "출고 창고", exact: true })
      .selectOption(target.id);
    await delivery
      .getByRole("combobox", { name: "로트 선택 1" })
      .selectOption(options.lots[0].id);
    await delivery
      .getByRole("button", { name: "납품 확정", exact: true })
      .click();
    await expect(delivery).toHaveCount(0);
    const deliveries = (await workspace()).documents.filter(
      (doc) => doc.kind === "delivery" && doc.sourceNumber === order.number,
    );
    expect(deliveries.map(({ total }) => total).sort()).toEqual([
      "1500",
      "500",
    ]);
    await choose(order.number);
    for (const { number } of deliveries)
      await expect(sales.locator(".salesDetail")).toContainText(number);
    await expect(
      sales.getByRole("button", { name: "납품 확정", exact: true }),
    ).toHaveCount(0);
    const invoice = sales.getByRole("region", {
      name: "청구 확정",
      exact: true,
    });
    async function bill(number: string, amount: string) {
      await choose(number);
      await sales
        .getByRole("button", { name: "청구 확정", exact: true })
        .click();
      await invoice.getByLabel("이번 수량 " + finishedCode).fill(amount);
      await invoice
        .getByRole("button", { name: "청구 확정", exact: true })
        .click();
      await expect(invoice).toHaveCount(0);
    }
    await bill(firstDelivery.number, "1");
    await choose(firstDelivery.number);
    await expect(sales.getByText("기처리량 1 EA / 잔량 2 EA")).toBeVisible();
    await bill(firstDelivery.number, "2");
    await bill(
      deliveries.find((doc) => doc.id !== firstDelivery.id)!.number,
      "1",
    );
    const invoiced = (await workspace()).documents.filter(
      (doc) =>
        doc.kind === "invoice" &&
        deliveries.some(({ number }) => number === doc.sourceNumber),
    );
    expect(invoiced.map(({ total }) => total).sort()).toEqual([
      "1000",
      "500",
      "500",
    ]);
    const financeContext = await browser.newContext({ baseURL });
    try {
      const finance = await financeContext.newPage();
      await signInWithPassword(finance, "finance-manager");
      await expect(finance).toHaveURL("/");
      const postingDate = new Intl.DateTimeFormat("sv-SE", {
        timeZone: "Asia/Seoul",
      }).format(new Date(invoiced[0].createdAt));
      const matched = [];
      for (
        let number = 1;
        number <= 10 && matched.length < invoiced.length * 2;
        number++
      ) {
        const response = await finance.request.get("/api/finance/reports", {
          params: { from: postingDate, to: postingDate, page: number },
        });
        expect(response.ok(), await response.text()).toBe(true);
        const report = (await response.json()) as FinanceReports;
        matched.push(
          ...report.ledger.filter((line) =>
            invoiced.some(({ number }) => number === line.description),
          ),
        );
        if (!report.hasNext) break;
      }
      for (const { number, total } of invoiced) {
        expect(matched.filter((line) => line.description === number)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              accountCode: "1100",
              debit: total,
              credit: "0",
            }),
            expect.objectContaining({
              accountCode: "4100",
              debit: "0",
              credit: total,
            }),
          ]),
        );
      }
    } finally {
      await financeContext.close();
    }
    await choose(firstDelivery.number);
    await expect(sales.getByText("기처리량 3 EA / 잔량 0 EA")).toBeVisible();
    expect(
      await sales.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
  } finally {
    await salesContext.close();
  }

  const outside: SubcontractWorkspace = await (
    await page.request.get("/api/subcontract")
  ).json();
  const externalOrder = await post<{ id: string; number: string }>(
    page,
    "/api/subcontract",
    {
      action: "order",
      orgId,
      supplierId: outside.suppliers[0].id,
      bomId,
      sourceId: source.id,
      targetId: target.id,
      quantity: "1",
    },
  );
  await page.goto("/subcontract");
  const externalRow = page
    .getByRole("region", { name: "외주 발주" })
    .getByRole("row")
    .filter({ hasText: externalOrder.number });
  await externalRow.click();
  await page
    .getByRole("button", { name: "외주 자재 지급", exact: true })
    .click();
  const send = page.getByRole("region", {
    name: "외주 자재 지급",
    exact: true,
  });
  await send.getByLabel("완성품 수량").fill("1");
  await send
    .getByRole("combobox", { name: "로트 선택 1" })
    .selectOption(openingId);
  await send.getByLabel("배부 수량").fill("1");
  await send
    .getByRole("button", { name: "외주 자재 지급", exact: true })
    .click();
  await expect(send).toHaveCount(0);
  if (
    !(await page
      .getByRole("button", { name: "외주 완성품 입고", exact: true })
      .isVisible())
  )
    await externalRow.click();
  await page
    .getByRole("button", { name: "외주 완성품 입고", exact: true })
    .click();
  const receive = page.getByRole("region", {
    name: "외주 완성품 입고",
    exact: true,
  });
  await receive.getByLabel("완성품 수량").fill("1");
  await receive
    .getByRole("group", { name: /검사 소재.*출고 로트/ })
    .getByRole("combobox", { name: "로트 선택 1" })
    .selectOption(openingId);
  await receive.getByLabel("배부 수량").fill("1");
  await receive.getByLabel("로트 번호", { exact: true }).fill(subcontractLot);
  await receive.getByLabel("제조일").fill(made);
  await receive
    .getByRole("button", { name: "외주 완성품 입고", exact: true })
    .click();
  await expect(receive).toHaveCount(0);

  const unclipped = (cell: Locator) =>
    cell.evaluate((el) =>
      [el, ...el.querySelectorAll("*")].every(
        (item) => item.scrollWidth <= item.clientWidth + 1,
      ),
    );
  // 1440px에서 로트 마스터의 품목 코드와 이름이 말줄임 없이 보이고,
  // 패널 안의 필터와 개시 선택 상자는 패널 제목과 같은 안쪽 여백을 둔다.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/lot-trace");
  const master = page.getByRole("region", { name: "로트 마스터" });
  await master.getByLabel("로트 번호 검색").fill(openingLot);
  const itemCell = master.getByRole("gridcell", {
    name: rawCode + " / 검사 소재",
    exact: true,
  });
  await expect(itemCell).toBeVisible();
  expect(await unclipped(itemCell)).toBe(true);
  const grid = master.locator(".ag-grid-viewport");
  await expect(
    grid.getByRole("columnheader", { name: "로트 번호" }),
  ).toBeVisible();
  await expect
    .poll(() =>
      itemCell.evaluate((cell) => {
        const viewport = cell.closest(".ag-grid-viewport")!;
        const bounds = viewport.getBoundingClientRect();
        const header = viewport
          .querySelector('[role="columnheader"][col-id="code"]')!
          .getBoundingClientRect();
        const row = cell.closest(".ag-row")!.getBoundingClientRect();
        const item = cell.getBoundingClientRect();
        const bottom = bounds.top + viewport.clientTop + viewport.clientHeight;
        return (
          header.height > 0 &&
          row.height > 0 &&
          header.top >= bounds.top &&
          header.left >= bounds.left &&
          header.right <= bounds.right &&
          header.bottom <= row.top &&
          row.bottom <= bottom &&
          item.left >= bounds.left &&
          item.right <= bounds.right
        );
      }),
    )
    .toBe(true);
  for (const [region, name] of [
    [master, "조회 품목"],
    [page.getByRole("region", { name: "품목 로트 추적 개시" }), "개시 품목"],
  ] as const) {
    const panel = (await region.boundingBox())!;
    const field = (await region
      .getByRole("combobox", { name, exact: true })
      .boundingBox())!;
    expect(field.x - panel.x).toBeGreaterThanOrEqual(16);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/lot-trace");
  await page.getByLabel("로트 번호 검색").fill(openingLot);
  // 390px에서도 로트 마스터의 제조일은 말줄임 없이 보인다.
  const madeCell = page
    .getByRole("region", { name: "로트 마스터" })
    .getByRole("gridcell", { name: made, exact: true });
  await expect(madeCell).toHaveCount(1);
  expect(await unclipped(madeCell)).toBe(true);
  await page
    .getByRole("region", { name: "로트 마스터" })
    .getByRole("row")
    .filter({ hasText: openingLot })
    .click();
  const forward = page.getByRole("region", { name: "전방 추적", exact: true });
  await expect(
    page.getByRole("region", { name: "개시 실사 배부", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "로트 상세", exact: true }),
  ).toContainText("가상 실사 " + suffix);
  await expect(
    forward.getByRole("button", { name: new RegExp(subcontractLot) }),
  ).toBeVisible();
  await forward
    .getByRole("button", { name: new RegExp(productionLot) })
    .click();
  await expect(
    page
      .getByRole("region", { name: "후방 추적", exact: true })
      .getByRole("button", { name: new RegExp(openingLot) }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "현재 로트 잔량" })
      .getByRole("gridcell", { name: "1", exact: true }),
  ).toBeVisible();
  const history = page.getByRole("region", { name: "로트 수불 이력" });
  const lotCell = history
    .getByRole("gridcell", { name: productionLot, exact: true })
    .first();
  await expect(lotCell).toBeVisible();
  // 390px에서도 로트 번호가 말줄임 없이 끝자리까지 보인다.
  expect(
    await lotCell.evaluate((cell) =>
      [cell, ...cell.querySelectorAll("*")].every(
        (el) => el.scrollWidth <= el.clientWidth + 1,
      ),
    ),
  ).toBe(true);
  // 원천 문서 열은 내부 ID가 아니라 문서 번호를 보여 준다. 외주 수탁 창고 코드는 시스템 생성값이라 제외한다.
  for (const text of await history
    .locator('[role="gridcell"][col-id="source"]')
    .allInnerTexts())
    expect(text).not.toMatch(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
    );
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);

  const afterDelivery = await manufacturing<{ id: string }>({
    action: "workOrder",
    code: "LOT-WO-POST-" + suffix,
    bomId,
    sourceId: source.id,
    targetId: target.id,
    quantity: "1",
  });
  await page.goto("/manufacturing");
  await page.getByRole("button", { name: "생산", exact: true }).click();
  await page
    .getByRole("button", { name: "생산실적 등록", exact: true })
    .click();
  const nextProduction = page.getByRole("group", {
    name: "생산실적 등록",
    exact: true,
  });
  await nextProduction
    .getByRole("combobox", { name: "작업지시", exact: true })
    .selectOption(afterDelivery.id);
  const incoming = nextProduction.getByRole("group", {
    name: /검사 완성품.*입고 로트/,
  });
  await expect(
    incoming.getByText(
      "출고 또는 소모한 로트에는 생산 실적을 합산할 수 없습니다.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    incoming.getByRole("option", { name: new RegExp(productionLot) }),
  ).toHaveCount(0);
});
