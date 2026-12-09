import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("좁은 화면에서 거래처와 영업 기회를 등록하고 다시 조회한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInWithPassword(page, "sales-manager");
  await expect(page).toHaveURL("/");
  await page.goto("/sales");

  const code = "QA-" + randomUUID().slice(0, 8).toUpperCase();
  const customer = "가상 거래처 " + code;
  const title = "가상 기회 " + code;
  await page.getByRole("button", { name: "거래처 등록", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "거래처 등록" }),
  ).toBeFocused();
  await page.getByRole("textbox", { name: "거래처 코드" }).fill(code);
  await page.getByRole("textbox", { name: "거래처 이름" }).fill(customer);
  await page.getByRole("textbox", { name: "거래처 이름" }).press("Enter");
  await expect(
    page.getByRole("status").filter({ hasText: code }),
  ).toContainText("저장했습니다.");

  await page
    .getByRole("button", { name: "영업 기회 등록", exact: true })
    .click();
  await page.getByRole("combobox", { name: "거래처" }).selectOption({
    label: code + " / " + customer,
  });
  await page.getByRole("textbox", { name: "제목" }).fill(title);
  await page
    .getByRole("combobox", { name: "담당자" })
    .selectOption({ index: 1 });
  await page.getByRole("textbox", { name: "제목" }).press("Enter");
  await expect(
    page.getByRole("status").filter({ hasText: "OPP-" }),
  ).toContainText("저장했습니다.");
  await page.reload();
  // AG Grid virtualizes columns. The transaction's title is also available in the row detail.
  await page.getByRole("gridcell").filter({ hasText: /^OPP-/ }).first().click();
  await expect(
    page.getByRole("heading", { name: /^OPP-.*영업 기회$/ }),
  ).toBeVisible();
  await expect(
    page.getByText(customer + " / " + title, { exact: true }),
  ).toBeVisible();
});
