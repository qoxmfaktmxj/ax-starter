import { expect, test } from "@playwright/test";
import { fixturePassword, signInToEmployees } from "./login";

test("언어 전환은 입력값을 보존하고 같은 브라우저에서만 유지된다", async ({
  page,
  browser,
  baseURL,
}) => {
  await page.goto("/login");
  await page.getByLabel("아이디").fill("hr-admin");
  await page.getByLabel("언어", { exact: true }).selectOption("en");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByLabel("Username")).toHaveValue("hr-admin");
  await page.getByLabel("Password", { exact: true }).fill(fixturePassword());
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Groupware", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("navigation", { name: "Business systems" })
    .getByRole("link", { name: /Mail/ })
    .click();
  await page.getByRole("button", { name: "Compose", exact: true }).click();
  await page.getByLabel("Subject").fill("입고 장부");
  await page.getByRole("button", { name: "Display settings" }).click();
  await page.getByLabel("Language", { exact: true }).selectOption("ko");
  await page.getByRole("button", { name: "닫기" }).click();
  await expect(page.getByLabel("제목")).toHaveValue("입고 장부");
  await page.goto("/login");
  await page.getByLabel("언어", { exact: true }).selectOption("en");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  const other = await browser.newContext({ baseURL });
  try {
    const tab = await other.newPage();
    await tab.goto("/login");
    await expect(tab.getByRole("heading", { name: "로그인" })).toBeVisible();
  } finally {
    await other.close();
  }
});

test("영어로 전환하면 선택한 사원과 표 상태가 유지된다", async ({ page }) => {
  await signInToEmployees(page, "hr-admin");
  const row = page
    .getByRole("row")
    .filter({ hasText: "E001" })
    .getByRole("checkbox");
  await row.click();
  await page.getByRole("button", { name: "화면 설정" }).click();
  await page.getByLabel("언어", { exact: true }).selectOption("en");
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(
    page.getByRole("columnheader", { name: "Employee ID", exact: true }),
  ).toBeVisible();
  await expect(row).toBeChecked();
  await expect(page.locator(".ag-paging-panel")).toContainText("Page");
});
