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

test("사원 조회 권한 없는 계정은 내 인사정보 주소를 직접 열어도 프로필을 읽을 수 없다", async ({
  page,
}) => {
  await signInWithPassword(page, "purchase-buyer");
  await expect(page).toHaveURL("/");
  await expect(
    page
      .getByRole("navigation", { name: "주 메뉴" })
      .getByRole("link", { name: "내 인사정보", exact: true }),
  ).toHaveCount(0);
  await page.goto("/my-profile");
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(
    "인사 정보를 조회할 권한이 없습니다",
  );
  await expect(page.locator("dl")).toHaveCount(0);
});
