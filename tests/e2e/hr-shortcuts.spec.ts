import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("HR 시스템 바로가기는 실제 조직 관리 탭과 새 교육 신청을 연다", async ({
  page,
}) => {
  await signInWithPassword(page, "hr-admin");
  await expect(page).toHaveURL("/");
  for (const [label, section, tab] of [
    ["계정 연결", "accounts", "계정 연결"],
    ["조직 책임자 지정", "managers", "조직 책임자"],
  ]) {
    await page.goto("/?system=hr");
    await page
      .getByRole("navigation", { name: "인사 업무 바로가기" })
      .getByRole("link", { name: label, exact: true })
      .click();
    await expect(page).toHaveURL("/organization?section=" + section);
    await expect(
      page.getByRole("tab", { name: tab, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await page.reload();
    await expect(
      page.getByRole("tab", { name: tab, exact: true }),
    ).toHaveAttribute("aria-selected", "true");
  }
  await page.goto("/?system=hr");
  await page
    .getByRole("navigation", { name: "인사 업무 바로가기" })
    .getByRole("link", { name: "새 교육 신청" })
    .click();
  await expect(page).toHaveURL("/my-requests?new=1");
  await expect(page.getByRole("textbox", { name: /신청 사유/ })).toBeVisible();
});
