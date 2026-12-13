import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type { ManufacturingSnapshot } from "../../packages/contracts/manufacturing";
import { signInWithPassword } from "./login";

async function post<T>(page: Page, path: string, payload: object): Promise<T> {
  const response = await page.request.post(path, {
    headers: { Origin: new URL(page.url()).origin },
    data: { ...payload, requestId: randomUUID() },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return response.json();
}

test("부적합 판정 수량을 격리하고 특채 사용으로 해제한 뒤 좁은 화면에서 상세를 확인한다", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  await signInWithPassword(page, "production-manager");
  await expect(page).toHaveURL("/");
  const base: ManufacturingSnapshot = await (
    await page.request.get("/api/manufacturing")
  ).json();
  const orgId = base.orgId!;
  const make = <T = { id: string }>(payload: object) =>
    post<T>(page, "/api/manufacturing", { orgId, ...payload });
  const raw = await make({
    action: "item",
    code: "NC-R-" + suffix,
    name: "부적합 소재",
    unit: "EA",
  });
  const product = await make({
    action: "item",
    code: "NC-F-" + suffix,
    name: "부적합 완성품",
    unit: "EA",
  });
  const source = await make({
    action: "warehouse",
    code: "NC-S-" + suffix,
    name: "부적합 자재창고",
  });
  const target = await make({
    action: "warehouse",
    code: "NC-T-" + suffix,
    name: "부적합 완제품창고",
  });
  await make({
    action: "warehouse",
    code: "NC-Q-" + suffix,
    name: "부적합 격리창고",
    quarantine: true,
  });
  await make({
    action: "movement",
    kind: "RECEIPT",
    itemId: raw.id,
    targetId: source.id,
    quantity: "5",
    valuation: base.valuationActive
      ? { unitCost: "20", reference: "가상 입고 원가" }
      : undefined,
  });
  const bom = await make({
    action: "bom",
    code: "NC-B-" + suffix,
    productId: product.id,
    materials: [{ itemId: raw.id, quantity: "1" }],
  });
  const order = await make({
    action: "workOrder",
    code: "NC-WO-" + suffix,
    bomId: bom.id,
    sourceId: source.id,
    targetId: target.id,
    quantity: "5",
  });
  const production = await make({
    action: "production",
    orderId: order.id,
    quantity: "5",
    rowVersion: 1,
  });
  const standard = await make({
    action: "qualityStandard",
    code: "NC-QC-" + suffix,
    itemId: product.id,
    checks: [{ code: "V", name: "외관", kind: "VISUAL" }],
  });
  await make({
    action: "inspection",
    entryId: production.id,
    standardId: standard.id,
    readings: [{ code: "V", value: "FAIL", note: "도장 불량" }],
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/nonconformance");
  const create = page.getByRole("region", { name: "부적합 격리" });
  const inset = async (region: typeof create) => {
    const panel = (await region.boundingBox())!;
    const form = (await region.locator("form").first().boundingBox())!;
    return form.x - panel.x;
  };
  expect(await inset(create)).toBeGreaterThanOrEqual(12);
  const select = create.getByRole("combobox", { name: "부적합 판정 검사" });
  await select.selectOption({
    label: "NC-F-" + suffix + " / 부적합 완성품 / 미격리 5",
  });
  // 1440px에서 선택한 품목 이름이 선택 상자 안에 들어간다.
  expect(
    await select.evaluate((el: HTMLSelectElement) => {
      const probe = document.createElement("span");
      probe.style.font = getComputedStyle(el).font;
      probe.textContent = el.selectedOptions[0].text;
      document.body.append(probe);
      const width = probe.getBoundingClientRect().width;
      probe.remove();
      return width < el.clientWidth - 24;
    }),
  ).toBe(true);
  await create
    .getByRole("combobox", { name: "부적합 판정 검사" })
    .selectOption({ label: "NC-F-" + suffix + " / 부적합 완성품 / 미격리 5" });
  await create
    .getByRole("combobox", { name: "현재 보관 창고" })
    .selectOption({ label: "NC-T-" + suffix + " / 부적합 완제품창고" });
  await create
    .getByRole("combobox", { name: "격리 창고", exact: true })
    .selectOption({ label: "NC-Q-" + suffix + " / 부적합 격리창고" });
  await create.getByLabel("격리 수량", { exact: true }).fill("2");
  await create.getByLabel("부적합 코드", { exact: true }).fill("NC-" + suffix);
  await create.getByLabel("부적합 내용", { exact: true }).fill("도장 불량 2개");
  await create.getByRole("button", { name: "격리 등록" }).click();
  await expect(
    page.getByText("부적합 수량을 격리했습니다.", { exact: true }),
  ).toBeVisible();

  const codeCell = page.getByRole("gridcell", { name: "NC-" + suffix });
  expect(
    await codeCell.evaluate((cell) =>
      [cell, ...cell.querySelectorAll("*")].every(
        (el) => el.scrollWidth <= el.clientWidth + 1,
      ),
    ),
  ).toBe(true);
  // 1440px 목록에서 품목 코드와 이름도 말줄임 없이 보인다.
  expect(
    await page
      .getByRole("gridcell", {
        name: "NC-F-" + suffix + " / 부적합 완성품",
        exact: true,
      })
      .evaluate((cell) =>
        [cell, ...cell.querySelectorAll("*")].every(
          (el) => el.scrollWidth <= el.clientWidth + 1,
        ),
      ),
  ).toBe(true);
  await codeCell.click();
  const detail = page.getByRole("region", {
    name: "부적합 상세 / NC-" + suffix,
  });
  await expect(detail).toContainText("처리 대기");
  expect(await inset(detail)).toBeGreaterThanOrEqual(12);
  await detail
    .getByRole("combobox", { name: "처리 구분" })
    .selectOption({ label: "재작업" });
  await detail.getByRole("button", { name: "자재 추가" }).click();
  const remove = detail.getByRole("button", { name: "제거", exact: true });
  // 행 삭제 버튼은 열 전체로 늘어나지 않고 글자 너비만 차지한다.
  expect((await remove.boundingBox())!.width).toBeLessThan(120);
  await remove.click();
  await detail
    .getByRole("combobox", { name: "처리 구분" })
    .selectOption({ label: "특채 사용" });
  await detail.getByLabel("처리 수량", { exact: true }).fill("2");
  await detail.getByLabel("특채 사유", { exact: true }).fill("고객 승인 특채");
  await detail.getByRole("button", { name: "처리 등록" }).click();
  await expect(
    page.getByText("처리 결과를 저장했습니다.", { exact: true }),
  ).toBeVisible();
  await expect(detail).toContainText("종결");
  await expect(page.getByRole("region", { name: "처리 이력" })).toContainText(
    "고객 승인 특채",
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(detail).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});
