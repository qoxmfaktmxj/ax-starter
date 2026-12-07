import { test, expect } from "@playwright/test";
import { signInWithPassword } from "./login";

test("기본 주간근무 배정에서 개인 정정, 승인, 주 집계와 월 마감까지 처리한다", async ({
  page,
  browser,
  baseURL,
}) => {
  const empCtx = await browser.newContext({ baseURL });
  const emp = await empCtx.newPage();
  try {
    await signInWithPassword(page, "org-manager");
    await expect(page).toHaveURL("/");
    await page.goto("/my-profile");
    await page.getByRole("button", { name: "소속 근태", exact: true }).click();
    await page
      .getByRole("row")
      .filter({ hasText: "E007" })
      .getByRole("button")
      .click();
    const manager = page.getByRole("region", { name: "근무표와 정산" });
    const day = "2025-09-01";
    await manager.getByLabel("기준일").fill(day);
    await manager.getByRole("button", { name: "근무표", exact: true }).click();
    await manager.getByLabel("적용 시작일").fill(day);
    await manager.getByLabel("적용 종료일").fill(day);
    await manager
      .getByRole("button", { name: "근무표 배정", exact: true })
      .click();
    await expect(
      manager.getByRole("status").filter({ hasText: "근무표를 배정했습니다." }),
    ).toBeVisible();
    await signInWithPassword(emp, "purchase-user");
    await expect(emp).toHaveURL("/");
    await emp.goto("/my-profile");
    await emp
      .getByRole("button", { name: "근무표와 정산", exact: true })
      .click();
    const self = emp.getByRole("region", { name: "근무표와 정산" });
    await self.getByLabel("기준일").fill(day);
    await expect(
      self.getByRole("cell", { name: "타각 누락", exact: true }),
    ).toBeVisible();
    await self.getByRole("button", { name: "정정 신청", exact: true }).click();
    await self.getByLabel("타각 종류").first().selectOption("IN");
    await self.getByLabel("누락 시각").first().fill("09:00");
    for (const [kind, time] of [
      ["BREAK", "12:00"],
      ["RESUME", "13:00"],
      ["OUT", "18:00"],
    ]) {
      await self.getByRole("button", { name: "타각 추가" }).click();
      await self.getByLabel("타각 종류").last().selectOption(kind);
      await self.getByLabel("누락 시각").last().fill(time);
    }
    await self.getByLabel("정정 사유").fill("로컬 교육일의 누락 기록 확인");
    await self.getByRole("button", { name: "정정 신청 제출" }).click();
    await expect(self.getByText("로컬 교육일의 누락 기록 확인")).toBeVisible();
    await manager.getByRole("button", { name: "새로고침" }).click();
    await manager.getByRole("button", { name: /^정정 신청/ }).click();
    await manager.getByRole("button", { name: "승인", exact: true }).click();
    await expect(manager.getByText(/승인 완료/)).toBeVisible();
    await manager.getByRole("button", { name: "월 마감", exact: true }).click();
    await manager.getByRole("button", { name: "이 달 마감" }).click();
    await manager.getByRole("button", { name: "마감 확정" }).click();
    await expect(manager.getByText("마감 완료", { exact: true })).toBeVisible();
    await expect(manager.locator(".dayWorkTotals dd").nth(1)).toHaveText(
      "8시간 0분",
    );
    await self.getByRole("button", { name: "새로고침" }).click();
    await expect(self.getByText(/승인 완료/)).toBeVisible();
    await expect(
      self.getByRole("button", { name: "정정 신청 제출" }),
    ).toHaveCount(0);
  } finally {
    await empCtx.close();
  }
});
