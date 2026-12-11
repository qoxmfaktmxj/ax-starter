import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("조직별 지급 기준을 등록하고 월말과 휴일 보정 결과를 조회한다", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInWithPassword(page, "hr-admin");
  await expect(page).toHaveURL("/");
  const code = "ZZ-PAY-" + randomUUID().slice(0, 8).toUpperCase();
  const created = await page.request.post("/api/org-master", {
    headers: { Origin: baseURL! },
    data: {
      id: null,
      rowVersion: null,
      requestId: randomUUID(),
      code,
      name: "지급일 검증 " + code,
      parentId: null,
    },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const { id } = await created.json();
  await page.goto("/pay-profiles");
  await page
    .getByRole("button", { name: "급여 지급일정", exact: true })
    .click();
  await page
    .getByRole("combobox", { name: "조회 조직", exact: true })
    .selectOption(id);
  const form = page.getByRole("region", {
    name: "지급 기준 등록",
    exact: true,
  });
  await form.getByLabel("기준 명칭").fill("익월 말일 지급");
  await form.getByLabel("적용 시작 귀속월").fill("2096-02");
  await form.getByLabel("지급 월", { exact: true }).selectOption("1");
  await form.getByLabel("휴일 보정").selectOption("PREVIOUS");
  await form.getByRole("button", { name: "지급 기준 저장" }).click();
  const detail = page.getByRole("region", {
    name: "귀속월 지급일",
    exact: true,
  });
  await expect(detail).toContainText("2096-03-30");
  await expect(detail).toContainText("2096-03-31");
  await detail.getByRole("button", { name: "지급 기준 예약 취소" }).click();
  await expect(detail).toContainText(
    "해당 귀속월에 적용되는 지급 기준이 없습니다.",
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});
