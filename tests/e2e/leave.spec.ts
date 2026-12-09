import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { LeaveOverview } from "../../packages/contracts/leave";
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

test("좁은 화면에서 전년도 휴가를 이월하고 본인이 이월 잔액을 조회한다", async ({
  page,
  browser,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInWithPassword(page, "hr-admin");
  await page.goto("/leave");
  const response = await page.request.get("/api/leave");
  expect(response.ok()).toBe(true);
  const { year } = (await response.json()) as LeaveOverview;
  const code = "E2E-" + randomUUID().slice(0, 8).toUpperCase();
  const name = "이월 검증 " + code;
  const post = async (command: Record<string, unknown>) => {
    const response = await page.request.post("/api/leave", {
      headers: { Origin: new URL(page.url()).origin },
      data: { ...command, requestId: randomUUID() },
    });
    expect(response.ok(), await response.text()).toBe(true);
    return (await response.json()) as { id: string };
  };
  const previous = await post({
    action: "createPolicy",
    year: year - 1,
    code,
    name,
    unit: 30,
  });
  const current = await post({
    action: "createPolicy",
    year,
    code,
    name,
    unit: 30,
  });
  await post({
    action: "grant",
    policyId: previous.id,
    minutes: 480,
    employeeId: "00000000-0000-4000-8000-000000000002",
  });

  await page
    .getByRole("button", { name: "휴가 승인/부여", exact: true })
    .click();
  await page.getByRole("textbox", { name: "사번/성명" }).fill("E002");
  await page.getByRole("button", { name: "조회", exact: true }).click();
  await page
    .getByRole("combobox", { name: "대상 사원" })
    .selectOption({ index: 1 });
  await page
    .getByRole("combobox", { name: "이월 대상 기준" })
    .selectOption(current.id);
  await expect(
    page.getByText("전년도 가용 480분", { exact: false }),
  ).toBeVisible();
  await page.getByRole("spinbutton", { name: "이월 한도 (분)" }).fill("300");
  await page.getByRole("spinbutton", { name: "이월 시간 (분)" }).fill("240");
  await page.getByLabel("이월 유효기한").fill(year + "-12-31");
  await page.getByRole("button", { name: "휴가 이월 실행" }).click();
  await expect(page.getByText("휴가를 이월했습니다.")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "휴가 이월 내역", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);

  const employeeContext = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  try {
    const employee = await employeeContext.newPage();
    await signInWithPassword(employee, "org-manager");
    await employee.goto("/leave");
    const balance = employee
      .getByRole("region", { name: "휴가 기준과 잔액" })
      .getByRole("row")
      .filter({
        has: employee.getByRole("rowheader", { name, exact: true }),
      });
    await expect(
      balance.getByRole("cell", { name: "240", exact: true }),
    ).toHaveCount(2);
    await expect(
      balance.getByRole("cell", { name: year + "-12-31", exact: true }),
    ).toBeVisible();
    await expect(
      employee.getByRole("heading", { name: "휴가 이월 내역", exact: true }),
    ).toBeVisible();
    expect(
      await employee.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
  } finally {
    await employeeContext.close();
  }
});
