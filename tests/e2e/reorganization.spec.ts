import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("조직개편안을 검토해 예약하고 기준일 조직도에서 전후를 확인한 뒤 취소한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInWithPassword(page, "hr-admin");
  await expect(page).toHaveURL("/");
  await page.goto("/org-master");
  const code = "RG-" + randomUUID().slice(0, 8).toUpperCase();
  const name = "가상 신설부서 " + code;
  const noScroll = () =>
    page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

  await page.getByRole("button", { name: "조직개편안", exact: true }).click();
  await page.getByLabel("개편안 제목").fill("가상 개편 " + code);
  await page.getByLabel("효력일", { exact: true }).fill("2099-03-01");
  const add = page.getByRole("form", { name: "변경 추가" });
  await add.getByLabel("부서 코드").fill(code);
  await add.getByLabel("부서 이름").fill(name);
  await add.getByRole("button", { name: "변경 추가", exact: true }).click();
  await page.getByRole("button", { name: "임시저장", exact: true }).click();
  await expect(page.getByText("검토 결과 예약할 수 있습니다.")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "효력일 후 조직도" }),
  ).toContainText(name);
  expect(await noScroll()).toBe(true);
  await page.getByRole("button", { name: "예약 확정", exact: true }).click();
  await expect(page.getByText("조직개편안을 예약했습니다.")).toBeVisible();

  await page.getByRole("button", { name: "부서", exact: true }).click();
  await page.getByLabel("조회 기준일").fill("2099-02-28");
  await expect(page.getByLabel("기준일 조직도")).not.toContainText(name);
  await page.getByLabel("조회 기준일").fill("2099-03-01");
  await expect(page.getByLabel("기준일 조직도")).toContainText(name);
  // 기준일 조직도는 조회 전용이므로 옆의 부서 등록 양식도 잠긴다.
  const register = page.getByRole("region", { name: "부서 등록" });
  await expect(register.getByLabel("부서 코드")).toBeDisabled();
  await expect(
    register.getByRole("button", { name: "저장", exact: true }),
  ).toBeDisabled();
  expect(await noScroll()).toBe(true);
  await page.getByRole("button", { name: "현재 조직도", exact: true }).click();
  await expect(register.getByLabel("부서 코드")).toBeEnabled();

  await page.getByRole("button", { name: "조직개편안", exact: true }).click();
  await page
    .getByRole("button", { name: new RegExp("가상 개편 " + code) })
    .click();
  await expect(
    page.getByText("효력일 전날까지 예약을 취소할 수 있습니다."),
  ).toBeVisible();
  await page.getByRole("button", { name: "개편안 취소", exact: true }).click();
  await expect(page.getByText("조직개편안을 취소했습니다.")).toBeVisible();
  // 취소한 개편안에는 예약 취소 안내를 남기지 않는다.
  await expect(
    page.getByText("효력일 전날까지 예약을 취소할 수 있습니다."),
  ).toHaveCount(0);
  expect(await noScroll()).toBe(true);
});
