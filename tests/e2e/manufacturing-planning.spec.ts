import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { signInWithPassword } from "./login";

async function planningFixture(page: Page, baseURL: string | undefined) {
  await signInWithPassword(page, "production-manager");
  await expect(page).toHaveURL("/");
  await page.goto("/manufacturing");
  const response = await page.request.get("/api/manufacturing");
  expect(response.ok()).toBeTruthy();
  const { orgId } = await response.json();
  const code = randomUUID().slice(0, 8);
  const create = async (input: object) => {
    const result = await page.request.post("/api/manufacturing", {
      data: { ...input, orgId, requestId: randomUUID() },
      headers: { Origin: new URL(baseURL!).origin },
    });
    expect(result.ok()).toBeTruthy();
    return result.json();
  };
  return { code, create };
}

test("생산계획에서 창고 소요를 조회하고 갱신한 계획을 작업지시로 전환한다", async ({
  page,
  baseURL,
}) => {
  const { code, create } = await planningFixture(page, baseURL);
  const { id: material } = await create({
    action: "item",
    code: code + "-RAW",
    name: "자재",
    unit: "EA",
  });
  const { id: productId } = await create({
    action: "item",
    code: code + "-FG",
    name: "완제품",
    unit: "EA",
  });
  const { id: sourceId } = await create({
    action: "warehouse",
    code: code + "-S",
    name: "자재 창고",
  });
  const { id: targetId } = await create({
    action: "warehouse",
    code: code + "-T",
    name: "완제품 창고",
  });
  const { id: bomId } = await create({
    action: "bom",
    code,
    productId,
    materials: [{ itemId: material, quantity: "2" }],
  });
  await create({
    action: "movement",
    kind: "RECEIPT",
    itemId: material,
    quantity: "3",
    targetId: sourceId,
  });
  await page.getByRole("button", { name: "새로고침", exact: true }).click();
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await button("생산계획").click();
  await button("생산계획 등록").click();
  const form = page.getByRole("group", { name: "생산계획 등록", exact: true });
  await form.getByLabel("계획 코드").fill(code);
  await form
    .getByRole("combobox", { name: "자재 창고", exact: true })
    .selectOption(sourceId);
  await form
    .getByRole("combobox", { name: "완제품 창고", exact: true })
    .selectOption(targetId);
  await form
    .getByRole("combobox", { name: "생산 BOM", exact: true })
    .selectOption(bomId);
  await form.getByLabel("수요 수량").fill("4");
  await button("소요 계산 및 저장").click();
  await expect(
    page
      .getByRole("region", { name: "자재 소요/부족", exact: true })
      .getByRole("gridcell", { name: "5", exact: true }),
  ).toBeVisible();

  await create({
    action: "movement",
    kind: "RECEIPT",
    itemId: productId,
    quantity: "1",
    targetId,
  });
  await button("작업지시 전환").click();
  await expect(
    page
      .getByRole("alert")
      .filter({ hasText: "수요 또는 가용 수량이 바뀌었습니다." }),
  ).toBeVisible();
  await button("소요 다시 계산").click();
  await expect(
    page
      .getByRole("region", { name: "자재 소요/부족", exact: true })
      .getByRole("gridcell", { name: "6", exact: true }),
  ).toBeVisible();
  await button("작업지시 전환").click();
  await expect(
    page.getByRole("heading", { name: code + " / 전환 완료", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/생성된 작업지시 \/ PL-/)).toBeVisible();
});

test("생산계획에서 반제품 BOM을 선택하고 부족분과 완제품 작업지시를 전환한다", async ({
  page,
  baseURL,
}) => {
  const { code, create } = await planningFixture(page, baseURL);
  const item = async (name: string) =>
    (
      await create({
        action: "item",
        code: code + "-" + name,
        name,
        unit: "EA",
      })
    ).id;
  const raw = await item("자재");
  const part = await item("반제품");
  const product = await item("완제품");
  const { id: sourceId } = await create({
    action: "warehouse",
    code: code + "-S",
    name: "자재 창고",
  });
  const { id: targetId } = await create({
    action: "warehouse",
    code: code + "-T",
    name: "완제품 창고",
  });
  const bom = async (
    suffix: string,
    productId: string,
    itemId: string,
    quantity: string,
  ) =>
    (
      await create({
        action: "bom",
        code: code + suffix,
        productId,
        materials: [{ itemId, quantity }],
      })
    ).id;
  const partBom = await bom("-A", part, raw, "3");
  await bom("-B", part, raw, "1");
  const finalBom = await bom("-F", product, part, "2");
  await create({
    action: "movement",
    kind: "RECEIPT",
    itemId: part,
    quantity: "1",
    targetId: sourceId,
  });

  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await button("새로고침").click();
  await button("생산계획").click();
  await button("생산계획 등록").click();
  const form = page.getByRole("group", { name: "생산계획 등록", exact: true });
  await form.getByLabel("계획 코드").fill(code);
  await form
    .getByRole("combobox", { name: "자재 창고" })
    .selectOption(sourceId);
  await form
    .getByRole("combobox", { name: "완제품 창고" })
    .selectOption(targetId);
  await form.getByRole("combobox", { name: "생산 BOM" }).selectOption(finalBom);
  await form.getByLabel("수요 수량").fill("2");
  const choice = form.getByRole("region", {
    name: "반제품 BOM 선택",
    exact: true,
  });
  await choice
    .getByRole("combobox", { name: "반제품", exact: true })
    .selectOption(partBom);
  await button("소요 계산 및 저장").click();
  const sub = page.getByRole("region", { name: "반제품 소요", exact: true });
  await expect(
    sub.getByRole("gridcell", { name: code + "-A", exact: true }),
  ).toBeVisible();
  await expect(
    sub.getByRole("gridcell", { name: "3", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "자재 소요/부족", exact: true })
      .getByRole("gridcell", { name: "9", exact: true })
      .first(),
  ).toBeVisible();
  await button("작업지시 전환").click();
  await expect(page.getByText(/생성된 작업지시 \/ PL-.*?, PL-/)).toBeVisible();
});
