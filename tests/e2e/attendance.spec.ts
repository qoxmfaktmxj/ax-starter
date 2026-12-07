import { test, expect } from "@playwright/test";
import { signInWithPassword } from "./login";

test("직원은 타각과 휴게를 기록하고 관리자는 소속 직원의 당일 기록을 다시 조회한다", async ({
  page,
}) => {
  await signInWithPassword(page, "purchase-user");
  await expect(page).toHaveURL("/");
  await page.goto("/my-profile");
  const panel = page.getByRole("region", { name: "근태", exact: true });
  for (const kind of ["출근", "휴게 시작", "근무 복귀", "퇴근"]) {
    await panel.getByRole("button", { name: kind, exact: true }).click();
    await expect(panel.locator("li").last()).toContainText(kind);
  }
  await page.reload();
  await expect(panel.locator("li").last()).toContainText("퇴근");
  await expect(panel.getByRole("button", { name: "소속 근태" })).toHaveCount(0);
  await page.getByRole("button", { name: "로그아웃", exact: true }).click();
  await expect(page).toHaveURL("/login");
  await signInWithPassword(page, "org-manager");
  await expect(page).toHaveURL("/");
  await page.goto("/my-profile");
  await panel.getByRole("button", { name: "소속 근태" }).click();
  const row = panel.getByRole("row").filter({ hasText: "E007" });
  await row.locator("summary").click();
  await expect(row.locator("li").last()).toContainText("퇴근");
  await expect(panel.getByText("E013", { exact: true })).toHaveCount(0);
});
