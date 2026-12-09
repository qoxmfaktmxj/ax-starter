import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("관리자가 등록한 조직 휴무와 대체 근무를 직원 주간표에서 확인한다", async ({
  page,
  browser,
  baseURL,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInWithPassword(page, "org-manager");
  await expect(page).toHaveURL("/");
  const monday = "2034-01-02";
  const saturday = "2034-01-07";
  const response = await page.request.post("/api/attendance/work", {
    headers: { Origin: baseURL! },
    data: {
      type: "assign",
      id: randomUUID(),
      employeeNo: "E007",
      plan: {
        from: monday,
        to: saturday,
        weekdays: [1],
        daysOff: [],
        start: "09:00",
        end: "18:00",
        breakStart: "12:00",
        breakEnd: "13:00",
      },
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  await page.goto("/my-profile");
  await page.getByRole("button", { name: "소속 근태", exact: true }).click();
  await page
    .getByRole("button", { name: "조직 근무 달력", exact: true })
    .click();
  const calendar = page.getByRole("region", {
    name: "조직 근무 달력",
    exact: true,
  });
  await calendar.getByLabel("조회 월").fill("2034-01");
  await calendar.getByLabel("적용일").fill(monday);
  await calendar.getByLabel("표시 이름").fill("가상 창립 휴무");
  await calendar.getByRole("button", { name: "저장", exact: true }).click();
  await expect(calendar.getByText(/등록된 달력 항목이 없습니다/)).toHaveCount(
    0,
  );
  await expect(calendar.getByText(/2034-01-02.*가상 창립 휴무/)).toBeVisible();
  await calendar.getByLabel("적용일").fill(saturday);
  await calendar.getByLabel("구분").selectOption("WORKDAY");
  await calendar.getByLabel("표시 이름").fill("가상 대체 근무");
  await calendar.getByRole("button", { name: "저장", exact: true }).click();
  await expect(calendar.getByText(/2034-01-07.*가상 대체 근무/)).toBeVisible();

  const context = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  try {
    const employee = await context.newPage();
    await signInWithPassword(employee, "purchase-user");
    await expect(employee).toHaveURL("/");
    await employee.goto("/my-profile");
    await expect(
      employee.getByRole("button", { name: "조직 근무 달력" }),
    ).toHaveCount(0);
    await employee
      .getByRole("button", { name: "근무표와 정산", exact: true })
      .click();
    await employee.getByLabel("기준일").fill(monday);
    const holiday = employee
      .getByRole("row")
      .filter({ hasText: "가상 창립 휴무" });
    await expect(holiday.getByText("0 / 0", { exact: true })).toBeVisible();
    const workday = employee
      .getByRole("row")
      .filter({ hasText: "가상 대체 근무" });
    await expect(workday.getByText("480 / 0", { exact: true })).toBeVisible();
    await expect(
      workday.getByText("09:00 - 18:00", { exact: true }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});
