import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("본인 인사기록과 관리 화면을 분리해 연다", async ({ page }) => {
  await signInWithPassword(page, "hr-admin");
  await page.goto("/personnel");
  await expect(
    page.getByRole("heading", { name: "인사기록카드" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "내 인사기록" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "징계", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "인사기록 관리" }).click();
  await page.getByRole("textbox", { name: "사번/성명" }).fill("E003");
  await page.getByRole("button", { name: "조회", exact: true }).click();
  await page
    .getByRole("combobox", { name: "대상 사원" })
    .selectOption({ index: 1 });
  await expect(
    page.getByRole("button", { name: "징계", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "인사기록 초안 등록" }),
  ).toBeVisible();
});
