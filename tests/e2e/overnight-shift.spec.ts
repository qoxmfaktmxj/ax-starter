import { test, expect, type Locator } from "@playwright/test";
import { signInWithPassword } from "./login";

const total = (panel: Locator, label: string) =>
  panel
    .locator(".dayWorkTotals > div")
    .filter({ has: panel.page().getByText(label, { exact: true }) })
    .locator("dd");

test("월말 익일 근무를 배정하고 익일 정정, 승인, 월 마감과 다음 달 달력일 집계까지 확인한다", async ({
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
    const day = "2025-10-31";
    await manager.getByLabel("기준일").fill(day);
    await manager.getByRole("button", { name: "근무표", exact: true }).click();
    await manager.getByLabel("적용 시작일").fill(day);
    await manager.getByLabel("적용 종료일").fill(day);
    await manager.getByLabel("예정 출근").fill("22:00");
    await manager.getByLabel("예정 퇴근").fill("06:00");
    await manager.getByLabel("퇴근이 익일입니다.").check();
    await manager.getByLabel("휴게 시작일 구분").selectOption("1");
    await manager.getByLabel("휴게 시작 시각").fill("02:00");
    await manager.getByLabel("휴게 종료일 구분").selectOption("1");
    await manager.getByLabel("휴게 종료 시각").fill("02:30");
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
    await expect(self.getByText("22:00 - 익일 06:00").first()).toBeVisible();
    await expect(
      self.getByRole("cell", { name: "타각 누락", exact: true }),
    ).toBeVisible();
    await self.getByRole("button", { name: "정정 신청", exact: true }).click();
    await self.getByLabel("타각 종류").first().selectOption("IN");
    await self.getByLabel("타각 날짜").first().selectOption("0");
    await self.getByLabel("누락 시각").first().fill("22:00");
    for (const [kind, time] of [
      ["BREAK", "02:00"],
      ["RESUME", "02:30"],
      ["OUT", "06:00"],
    ]) {
      await self.getByRole("button", { name: "타각 추가" }).click();
      await self.getByLabel("타각 종류").last().selectOption(kind);
      await expect(self.getByLabel("타각 날짜").last()).toHaveValue("1");
      await self.getByLabel("누락 시각").last().fill(time);
    }
    await self.getByLabel("정정 사유").fill("월말 야간 교대 기록 확인");
    await self.getByRole("button", { name: "정정 신청 제출" }).click();
    await expect(self.getByText("월말 야간 교대 기록 확인")).toBeVisible();

    await manager.getByRole("button", { name: "새로고침" }).click();
    await manager.getByRole("button", { name: /^정정 신청/ }).click();
    await expect(manager.getByText(/2025-11-01 06:00/)).toBeVisible();
    await manager.getByRole("button", { name: "승인", exact: true }).click();
    await expect(manager.getByText(/승인 완료/)).toBeVisible();
    await manager.getByRole("button", { name: "월 마감", exact: true }).click();
    await expect(total(manager, "타각 근무")).toHaveText("7시간 30분");
    await expect(total(manager, "근무일 야간")).toHaveText("7시간 30분");
    await expect(total(manager, "달력일 실제 근무")).toHaveText("2시간 0분");
    await manager.getByRole("button", { name: "이 달 마감" }).click();
    await manager.getByRole("button", { name: "마감 확정" }).click();
    await expect(manager.getByText("마감 완료", { exact: true })).toBeVisible();

    await manager.getByLabel("기준일").fill("2025-11-01");
    await expect(total(manager, "달력일 실제 근무")).toHaveText("5시간 30분");
    await expect(total(manager, "타각 근무")).toHaveText("0시간 0분");
  } finally {
    await empCtx.close();
  }
});
