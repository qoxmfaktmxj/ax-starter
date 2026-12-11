import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type { FinanceCreditWorkspace } from "../../packages/contracts/finance";
import type { LotOptions } from "../../packages/contracts/inventory-lot";
import type { ManufacturingSnapshot } from "../../packages/contracts/manufacturing";
import type { SalesWorkspace } from "../../packages/contracts/sales";
import { signInWithPassword } from "./login";

async function post<T>(page: Page, path: string, data: object): Promise<T> {
  const response = await page.request.post(path, {
    headers: { Origin: new URL(page.url()).origin },
    data: { ...data, requestId: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

test("390px에서 원납품 LOT를 실물 반품하고 재무 계정에서 크레딧을 배부/환불한다", async ({
  page: stock,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const salesContext = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  const financeContext = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  const sales = await salesContext.newPage(),
    finance = await financeContext.newPage();
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  const code = "RETURN-" + suffix;
  const lot = "RETURN-LOT-" + suffix;
  const bank = "환불 검사은행 " + suffix;
  try {
    await signInWithPassword(stock, "production-manager");
    await expect(stock).toHaveURL("/");
    await signInWithPassword(sales, "sales-manager");
    await expect(sales).toHaveURL("/");
    await signInWithPassword(finance, "finance-manager");
    await expect(finance).toHaveURL("/");
    const production: ManufacturingSnapshot = await (
      await stock.request.get("/api/manufacturing")
    ).json();
    const salesData: SalesWorkspace = await (
      await sales.request.get("/api/sales")
    ).json();
    const orgId = salesData.orgId!;
    expect(production.orgId).toBe(orgId);
    const manufacture = <T>(data: object) =>
      post<T>(stock, "/api/manufacturing", { orgId, ...data });
    const sell = <T>(data: object) =>
      post<T>(sales, "/api/sales", { orgId, ...data });
    const item = await manufacture<{ id: string }>({
      action: "item",
      code,
      name: "반품 검사 품목",
      unit: "EA",
    });
    const warehouse = await manufacture<{ id: string }>({
      action: "warehouse",
      code: "RTW-" + suffix,
      name: "반품 검사 창고",
    });
    await manufacture({
      action: "movement",
      kind: "RECEIPT",
      itemId: item.id,
      targetId: warehouse.id,
      quantity: "4",
      valuation: production.valuationActive
        ? { unitCost: "80", reference: "가상 입고 평가" }
        : undefined,
    });
    await post(stock, "/api/manufacturing/lots", {
      action: "open",
      orgId,
      itemId: item.id,
      reference: "가상 로트 시작 원본",
      balances: [
        {
          warehouseId: warehouse.id,
          quantity: "4",
          lot: { code: lot, manufacturedOn: "2025-04-01" },
        },
      ],
    });
    const customer = await sell<{ id: string }>({
      action: "customer",
      code: "RTC-" + suffix,
      name: "반품 검사 거래처",
    });
    const opportunity = await sell<{ id: string }>({
      action: "opportunity",
      customerId: customer.id,
      ownerId: salesData.employees[0].id,
      title: "가상 반품 " + suffix,
    });
    const quote = await sell<{ id: string }>({
      action: "quotation",
      sourceId: opportunity.id,
      lines: [{ itemId: item.id, quantity: "4", unitPrice: "500" }],
    });
    const order = await sell<{ id: string }>({
      action: "order",
      sourceId: quote.id,
    });
    const lotParams = new URLSearchParams({
      orgId,
      purpose: "sales",
      sourceId: order.id,
      warehouseId: warehouse.id,
    });
    const options: LotOptions = await (
      await sales.request.get("/api/manufacturing/lots/options?" + lotParams)
    ).json();
    const originalLot = options.lots.find((row) => row.code === lot)!;
    const delivery = await sell<{ id: string; number: string }>({
      action: "delivery",
      sourceId: order.id,
      warehouseId: warehouse.id,
      lotAllocations: [
        {
          itemId: item.id,
          warehouseId: warehouse.id,
          direction: "OUT",
          quantity: "4",
          lotId: originalLot.id,
        },
      ],
    });
    const invoice = await sell<{ id: string; number: string }>({
      action: "invoice",
      sourceId: delivery.id,
    });
    const returnPath =
      "/api/sales/returns?" +
      new URLSearchParams({ orgId, deliveryId: delivery.id });
    expect((await finance.request.get(returnPath)).status()).toBe(403);
    expect((await sales.request.get("/api/finance/credits")).status()).toBe(
      403,
    );
    const creditPath = "/api/finance/credits";
    const opening: FinanceCreditWorkspace = await (
      await finance.request.get(creditPath)
    ).json();
    const bankAccount = await post<{ id: string }>(
      finance,
      "/api/finance/accounts",
      {
        code: "97" + Number.parseInt(suffix, 16).toString().padStart(10, "0"),
        name: bank,
        type: "ASSET",
        active: true,
        isBank: true,
      },
    );

    await sales.goto("/sales");
    await sales
      .getByRole("gridcell", { name: delivery.number, exact: true })
      .click();
    await sales.getByRole("button", { name: "실물 반품", exact: true }).click();
    const returns = sales.getByRole("region", {
      name: "실물 반품",
      exact: true,
    });
    await expect(returns).toContainText(delivery.number);
    await expect(returns).toContainText("납품 4 / 반품 0 / 반품 가능 4 EA");
    await expect(
      returns.getByLabel("미청구 반품 수량", { exact: true }),
    ).toBeDisabled();
    await returns
      .getByLabel(invoice.number + " 반품 수량", { exact: true })
      .fill("2");
    await returns.getByLabel("LOT " + lot + " 수량", { exact: true }).fill("2");
    await returns.getByLabel("반품 사유").fill("원납품 로트 가상 반품");
    await returns.getByRole("button", { name: "실물 반품 확정" }).click();
    await expect(
      sales
        .getByRole("status")
        .filter({ hasText: "실물 반품을 확정했습니다." }),
    ).toBeVisible();
    const history = sales.getByRole("region", { name: "실물 반품 이력" });
    const returnNumber = await history.getByText(/^SR-/).innerText();
    await expect(history).toContainText(invoice.number);
    await expect(returns).toContainText("납품 4 / 반품 2 / 반품 가능 2 EA");
    const stocked: ManufacturingSnapshot = await (
      await stock.request.get("/api/manufacturing")
    ).json();
    expect(
      Number(
        stocked.balances.find(
          (row) => row.itemId === item.id && row.warehouseId === warehouse.id,
        )?.quantity,
      ),
    ).toBe(2);
    const unchangedOrder: SalesWorkspace = await (
      await sales.request.get("/api/sales")
    ).json();
    expect(
      unchangedOrder.documents.find((row) => row.id === order.id)
        ?.remainingLines,
    ).toEqual([]);
    expect(
      await sales.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);

    await finance.goto("/finance");
    await finance
      .getByRole("button", { name: "매출 크레딧", exact: true })
      .click();
    const issue = finance.getByRole("region", { name: "반품 크레딧 발행" });
    const source: FinanceCreditWorkspace = await (
      await finance.request.get(creditPath)
    ).json();
    const sourceLine = source.sources.find(
      (row) => row.returnNumber === returnNumber,
    )!;
    await issue
      .getByRole("combobox", { name: "원반품 / 원청구" })
      .selectOption(sourceLine.id);
    await issue.getByLabel("크레딧 수량").fill("2");
    await issue.getByLabel("발행 사유").fill("확정 반품 대사");
    await expect(issue).toContainText("1,000");
    await issue.getByRole("button", { name: "크레딧 발행 확정" }).click();
    await expect(
      finance.getByRole("status").filter({ hasText: "크레딧을 발행했습니다." }),
    ).toBeVisible();
    const issued: FinanceCreditWorkspace = await (
      await finance.request.get(creditPath)
    ).json();
    const credit = issued.credits.find((row) => row.invoiceId === invoice.id)!;
    expect(credit).toMatchObject({
      balance: "1000",
      allocated: "0",
      refunded: "0",
    });
    const register = finance.getByRole("region", {
      name: "매출 크레딧",
      exact: true,
    });
    await register
      .getByRole("button", { name: credit.number, exact: true })
      .click();
    const allocate = finance.getByRole("region", { name: "크레딧 배부" });
    await expect(allocate).toContainText(returnNumber);
    await expect(allocate).toContainText(invoice.number);
    await allocate
      .getByRole("combobox", { name: "배부 대상 청구" })
      .selectOption(invoice.id);
    await allocate.getByLabel("배부 금액").fill("500");
    await allocate.getByRole("button", { name: "크레딧 배부 확정" }).click();
    await expect(
      finance.getByRole("status").filter({ hasText: "크레딧을 배부했습니다." }),
    ).toBeVisible();

    await register.getByRole("button", { name: "환불", exact: true }).click();
    const refund = finance.getByRole("region", { name: "크레딧 환불" });
    await refund
      .getByRole("combobox", { name: "환불 은행 계정" })
      .selectOption(bankAccount.id);
    await refund.getByLabel("환불 금액").fill("500");
    await refund.getByLabel("환불 사유").fill("가상 매출 크레딧 환불");
    await refund.getByRole("button", { name: "크레딧 환불 확정" }).click();
    await expect(
      finance.getByRole("status").filter({ hasText: "크레딧을 환불했습니다." }),
    ).toBeVisible();
    const closed: FinanceCreditWorkspace = await (
      await finance.request.get(creditPath)
    ).json();
    expect(closed.credits.find((row) => row.id === credit.id)).toMatchObject({
      returnNumber,
      amount: "1000",
      allocated: "500",
      refunded: "500",
      balance: "0",
    });
    expect(closed.invoices.find((row) => row.id === invoice.id)).toMatchObject({
      amount: "2000",
      paid: "0",
      credited: "500",
      balance: "1500",
    });
    expect(closed.reconciliationDifference).toBe(
      opening.reconciliationDifference,
    );
    expect(BigInt(closed.netReceivable) - BigInt(opening.netReceivable)).toBe(
      -500n,
    );
    expect(
      await finance.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
  } finally {
    await salesContext.close();
    await financeContext.close();
  }
});
