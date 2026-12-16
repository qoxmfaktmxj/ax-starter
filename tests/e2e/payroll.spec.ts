import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";
import type {
  PayrollStatement,
  PayrollView,
} from "../../packages/contracts/payroll";

test("좁은 화면에서 급여를 계산하고 검토한 후 본인 명세서로 전환한다", async ({
  page,
}) => {
  let statement: PayrollStatement | null = null;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        actorId: "payroll-test",
        dataScope: "ALL",
        permissions: ["payroll.manage", "payroll.self"],
        fields: {},
      },
    }),
  );
  await page.route("**/api/payroll**", async (route) => {
    if (route.request().method() === "POST") {
      const received = route.request().postDataJSON();
      if (received.action === "calculate") {
        expect(received).toMatchObject({
          employeeNo: "E003",
          month: "2025-04",
          statutoryVerification: "가상 자료 2025-04 v1",
        });
        statement = {
          employeeNo: "E003",
          employeeName: "급여 검사",
          status: "calculated",
          rowVersion: 1,
          month: received.month,
          payDate: received.payDate,
          attendance: {
            version: "fixture",
            closedAt: "2025-04-30T09:00:00Z",
            plannedMinutes: 480,
            workedMinutes: 420,
          },
          amounts: [
            {
              code: "BASE",
              name: "기본급",
              kind: "earning",
              amount: "3200000",
              reason: "사원관리 월 기본급",
            },
          ],
          gross: "3200000",
          deductions: "0",
          net: "3200000",
        };
      } else if (statement && received.action === "finalize") {
        expect(received).toMatchObject({ rowVersion: 1, reviewed: true });
        statement = { ...statement, status: "finalized", rowVersion: 2 };
      }
      await route.fulfill({ json: { id: "payroll-fixture" } });
      return;
    }
    const query = new URL(route.request().url()).searchParams;
    const mode = query.get("mode");
    if (mode === "self") {
      await route.fulfill({
        json: {
          mode,
          statement:
            query.get("month") === "2025-04" &&
            statement?.status === "finalized"
              ? statement
              : null,
        } satisfies PayrollView,
      });
      return;
    }
    await route.fulfill({
      json: {
        mode: "manage",
        employeeNo: "E003",
        employeeName: "급여 검사",
        attendanceClosed: true,
        afterRetirementMonth: false,
        monthlySalary: "3200000",
        items: [],
        benefits: [],
        statement,
        statutoryVerification: statement ? "가상 자료 2025-04 v1" : null,
      } satisfies PayrollView,
    });
  });

  await page.goto("/payroll");
  await page.getByLabel("귀속월", { exact: true }).fill("2025-04");
  await page.getByLabel("사번", { exact: true }).fill("E003");
  await page.getByRole("button", { name: "조회", exact: true }).click();
  await page.getByLabel("지급일", { exact: true }).fill("2025-05-02");
  await page
    .getByLabel("법정 공제 검증 근거", { exact: true })
    .fill("가상 자료 2025-04 v1");
  await page.getByRole("button", { name: "급여 계산", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "계산 결과 검토" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "급여 확정", exact: true }),
  ).toBeDisabled();
  await page
    .getByRole("checkbox", {
      name: "지급일, 지급/공제액 및 법정 공제 여부를 확인했습니다.",
    })
    .check();
  await page.getByRole("button", { name: "급여 확정", exact: true }).click();
  await expect(page.getByRole("heading", { name: "급여명세서" })).toBeVisible();
  await page
    .getByRole("button", { name: "내 급여명세서", exact: true })
    .click();
  await page.getByLabel("귀속월", { exact: true }).fill("2025-04");
  await page.getByRole("button", { name: "조회", exact: true }).click();
  const payslip = page.getByRole("region", { name: "급여명세서", exact: true });
  await expect(payslip.getByText("실지급액", { exact: true })).toBeVisible();
  await expect(payslip).toContainText("3,200,000 KRW");
  await expect(
    page.getByRole("button", { name: "급여 확정", exact: true }),
  ).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
});

test("좁은 월 급여대장에서 귀속월과 조직을 읽고 마감 조건을 선택한다", async ({
  page,
}) => {
  await signInWithPassword(page, "hr-admin");
  await expect(page).toHaveURL("/");
  await page.goto("/payroll");
  await page.getByRole("button", { name: "월 급여대장", exact: true }).click();
  const form = page.getByRole("form", { name: "월 급여대장 조회 조건" });
  const month = form.getByLabel("귀속월");
  const org = form.getByRole("combobox", { name: "조직" });
  const closed = form.getByRole("checkbox", { name: "근태 마감 사원만" });
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(org).toBeVisible();
    expect(await month.evaluate((el) => el.clientWidth)).toBeGreaterThanOrEqual(
      180,
    );
    expect(
      await closed.evaluate((el) => el.closest("label")!.offsetHeight),
    ).toBeLessThanOrEqual(44);
    await closed.check();
    await expect(closed).toBeChecked();
    await closed.uncheck();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
});
