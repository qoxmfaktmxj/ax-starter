import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("휴가 신청과 승인 화면을 좁은 화면에서 전환한다", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInWithPassword(page, "hr-admin");
  await page.goto("/leave");
  await expect(page.getByRole("heading", { name: "휴가 관리" })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "휴가 신청", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "휴가 승인/부여" }).click();
  await expect(
    page.getByRole("heading", { name: "휴가 기준 등록" }),
  ).toBeVisible();
  await page.getByRole("textbox", { name: "사번/성명" }).fill("E001");
  await page.getByRole("button", { name: "조회", exact: true }).click();
  await expect(
    page
      .getByRole("combobox", { name: "대상 사원" })
      .getByRole("option", { name: /\(E001\)/ }),
  ).toBeAttached();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});
