import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("생산계획에서 창고 소요를 조회하고 갱신한 계획을 작업지시로 전환한다", async ({
  page,
  baseURL,
}) => {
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
