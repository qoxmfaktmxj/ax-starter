import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("외주 발주에서 지급과 부분 입고를 처리하고 잔량을 확인한다", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInWithPassword(page, "production-manager");
  await expect(page).toHaveURL("/");
  await page.goto("/subcontract");
  const response = await page.request.get("/api/subcontract");
  expect(response.ok()).toBe(true);
  const { orgId } = await response.json();
  const tag = "SC-QA-" + randomUUID().slice(0, 8);
  async function manufacture(input: object) {
    const result = await page.request.post("/api/manufacturing", {
      headers: { Origin: baseURL! },
      data: { ...input, orgId, requestId: randomUUID() },
    });
    expect(result.ok()).toBe(true);
    return (await result.json()).id as string;
  }
  const materialId = await manufacture({
    action: "item",
    code: tag + "-M",
    name: "가상 원자재",
    unit: "EA",
  });
  const productId = await manufacture({
    action: "item",
    code: tag + "-P",
    name: "가상 완성품",
    unit: "EA",
  });
  const warehouseId = await manufacture({
    action: "warehouse",
    code: tag + "-W",
    name: "가상 내부 창고",
  });
  const bomId = await manufacture({
    action: "bom",
    code: tag + "-B",
    productId,
    materials: [{ itemId: materialId, quantity: "2" }],
  });
  await manufacture({
    action: "movement",
    kind: "RECEIPT",
    itemId: materialId,
    targetId: warehouseId,
    quantity: "6",
  });
  await page.reload();

  await page.getByRole("button", { name: "외주 발주 등록" }).click();
  await page
    .getByRole("combobox", { name: "공급사" })
    .selectOption({ index: 1 });
  await page.getByRole("combobox", { name: "BOM" }).selectOption(bomId);
  await page
    .getByRole("combobox", { name: "자재 출발 창고" })
    .selectOption(warehouseId);
  await page
    .getByRole("combobox", { name: "완성품 입고 창고" })
    .selectOption(warehouseId);
  await page.getByRole("textbox", { name: "완성품 수량" }).fill("3");
  await page.getByRole("button", { name: "외주 발주 등록" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "SC-" }),
  ).toContainText("저장했습니다.");
  const number = (
    await page.getByRole("status").filter({ hasText: "SC-" }).innerText()
  ).split(" / ")[0];
  const detail = page.getByRole("region", { name: number, exact: true });
  const selectOrder = () =>
    page.getByRole("gridcell", { name: number, exact: true }).click();
  await selectOrder();
  await detail.getByRole("button", { name: "외주 자재 지급" }).click();
  await page.getByRole("textbox", { name: "완성품 수량" }).fill("3");
  await page.getByRole("button", { name: "외주 자재 지급" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: number }),
  ).toContainText("저장했습니다.");
  await page.reload();
  await selectOrder();
  await detail.getByRole("button", { name: "외주 완성품 입고" }).click();
  await page.getByRole("textbox", { name: "완성품 수량" }).fill("1");
  await page.getByRole("button", { name: "외주 완성품 입고" }).click();
  await expect(detail.getByText(/입고 잔량 2/)).toBeVisible();
  await expect(detail.getByText(/가상 원자재 \/ 4 EA/)).toBeVisible();
});
