import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("퇴직 관리에서 체크리스트와 대상 사원을 조회한다", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInWithPassword(page, "hr-admin");
  await page.goto("/retirement");
  await expect(page.getByRole("heading", { name: "퇴직 관리" })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "퇴직 체크리스트 기준" }),
  ).toBeVisible();
  await page.getByRole("textbox", { name: "사번/성명" }).fill("E001");
  await page.getByRole("button", { name: "조회", exact: true }).click();
  await expect(
    page
      .getByRole("combobox", { name: "대상 사원" })
      .getByRole("option", { name: /\(E001\)/ }),
  ).toBeAttached();
  await expect(page.getByRole("heading", { name: "퇴직 이력" })).toBeVisible();
});
