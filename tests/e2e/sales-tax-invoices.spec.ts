import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type { ManufacturingSnapshot } from "../../packages/contracts/manufacturing";
import type { SalesWorkspace } from "../../packages/contracts/sales";
import type { SalesTaxInvoiceWorkspace } from "../../packages/contracts/sales-tax-invoice";
import { signInWithPassword } from "./login";

async function post<T>(page: Page, path: string, data: object): Promise<T> {
  const response = await page.request.post(path, {
    headers: { Origin: new URL(page.url()).origin },
    data: { ...data, requestId: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

test("390px에서 청구 세금계산서를 작성, 발행하고 대사 상태를 확인한다", async ({
  page: stock,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const salesContext = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  const sales = await salesContext.newPage();
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  try {
    await signInWithPassword(stock, "production-manager");
    await expect(stock).toHaveURL("/");
    await signInWithPassword(sales, "sales-manager");
    await expect(sales).toHaveURL("/");
    const production: ManufacturingSnapshot = await (
      await stock.request.get("/api/manufacturing")
    ).json();
    const salesData: SalesWorkspace = await (
      await sales.request.get("/api/sales")
    ).json();
    const orgId = salesData.orgId!;
    const manufacture = <T>(data: object) =>
      post<T>(stock, "/api/manufacturing", { orgId, ...data });
    const sell = <T>(data: object) =>
      post<T>(sales, "/api/sales", { orgId, ...data });
    const item = await manufacture<{ id: string }>({
      action: "item",
      code: "TAX-" + suffix,
      name: "세금계산서 검사 품목",
      unit: "EA",
    });
    const warehouse = await manufacture<{ id: string }>({
      action: "warehouse",
      code: "TXW-" + suffix,
      name: "세금계산서 검사 창고",
    });
    await manufacture({
      action: "movement",
      kind: "RECEIPT",
      itemId: item.id,
      targetId: warehouse.id,
      quantity: "2",
      valuation: production.valuationActive
        ? { unitCost: "80", reference: "가상 입고 평가" }
        : undefined,
    });
    const customer = await sell<{ id: string }>({
      action: "customer",
      code: "TXC-" + suffix,
      name: "세금계산서 검사 거래처",
    });
    const opportunity = await sell<{ id: string }>({
      action: "opportunity",
      customerId: customer.id,
      ownerId: salesData.employees[0].id,
      title: "가상 세금계산서 " + suffix,
    });
    const quote = await sell<{ id: string }>({
      action: "quotation",
      sourceId: opportunity.id,
      lines: [{ itemId: item.id, quantity: "2", unitPrice: "105" }],
    });
    const order = await sell<{ id: string }>({
      action: "order",
      sourceId: quote.id,
    });
    const delivery = await sell<{ id: string }>({
      action: "delivery",
      sourceId: order.id,
      warehouseId: warehouse.id,
    });
    const invoice = await sell<{ id: string; number: string }>({
      action: "invoice",
      sourceId: delivery.id,
    });

    await sales.goto("/sales-tax-invoices");
    await sales
      .getByRole("gridcell")
      .filter({ hasText: invoice.number })
      .first()
      .click();
    await expect(
      sales.getByRole("heading", { name: new RegExp("^" + invoice.number) }),
    ).toBeVisible();
    await sales
      .getByRole("textbox", { name: "공급받는자 사업자등록번호" })
      .fill("1234567890");
    await sales
      .getByRole("textbox", { name: "공급받는자 대표자" })
      .fill("가상 대표");
    await sales.getByRole("button", { name: "세금계산서 작성" }).click();
    await expect(
      sales.getByRole("status").filter({ hasText: "TI-" }),
    ).toContainText("저장했습니다.");

    const read = async () =>
      (await (
        await sales.request.get("/api/sales/tax-invoices?orgId=" + orgId)
      ).json()) as SalesTaxInvoiceWorkspace;
    const draft = (await read()).taxInvoices.find(
      (row) => row.invoiceId === invoice.id,
    )!;
    expect(draft).toMatchObject({
      status: "DRAFT",
      supplyAmount: "210",
      vatAmount: "21",
      totalAmount: "231",
    });
    await sales
      .getByRole("gridcell")
      .filter({ hasText: draft.number })
      .first()
      .click();
    await sales.getByRole("button", { name: "발행", exact: true }).click();
    await expect
      .poll(
        async () =>
          (await read()).invoices.find((row) => row.invoiceId === invoice.id)
            ?.status,
      )
      .toBe("MATCHED");
    expect(
      await sales.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  } finally {
    await salesContext.close();
  }
});
