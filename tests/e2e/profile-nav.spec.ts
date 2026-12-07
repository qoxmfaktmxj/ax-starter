import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("직원이 내 인사정보에서 본인 사번과 조직만 확인한다", async ({ page }) => {
  await signInWithPassword(page, "org-manager");
  await expect(page).toHaveURL("/");
  const menu = page.getByRole("navigation", { name: "주 메뉴" });
  await menu.getByRole("link", { name: "내 인사정보", exact: true }).click();
  await expect(page).toHaveURL("/my-profile");
  await expect(
    menu.getByRole("link", { name: "내 인사정보", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  const details = page.getByRole("region", { name: "기본 정보" });
  await expect(details).toContainText("E002");
  await expect(details).toContainText("김가람");
  await expect(details).toContainText("가상조직A");
  await expect(details).toContainText("조직 책임자");
  await expect(details).not.toContainText("E001");
  await page.reload();
  await expect(details).toContainText("E002");
});

test("사원 원장 조회 권한이 없는 직원은 본인 타각만 사용할 수 있다", async ({
  page,
}) => {
  await signInWithPassword(page, "purchase-buyer");
  await expect(page).toHaveURL("/");
  await page
    .getByRole("navigation", { name: "주 메뉴" })
    .getByRole("link", { name: "내 인사정보", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "오늘 근무시간" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "소속 근태" })).toHaveCount(0);
  await expect(page.locator("dl")).toHaveCount(0);
  expect((await page.request.get("/api/attendance/team")).status()).toBe(403);
});
