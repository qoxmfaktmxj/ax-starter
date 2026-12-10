import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type { WorkSheet } from "../../packages/contracts/day-work";
import type { PayrollView } from "../../packages/contracts/payroll";
import { signInWithPassword } from "./login";

const employeeNo = "E007";
type ManagementView = Extract<PayrollView, { mode: "manage" }>;
const request = (page: Page, url: string, data: object) =>
  page.request.post(url, {
    headers: { origin: new URL(page.url()).origin },
    data,
  });
async function post(page: Page, url: string, data: object) {
  const response = await request(page, url, {
    ...(url === "/api/payroll" ? { requestId: randomUUID() } : {}),
    ...data,
  });
  expect(response.ok(), (await response.text()).slice(0, 250)).toBeTruthy();
}

async function payroll(page: Page, month: string) {
  const response = await page.request.get("/api/payroll", {
    params: { mode: "manage", employeeNo, month },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  return (await response.json()) as ManagementView;
}

async function closeUnusedMonth(admin: Page, employee: Page) {
  for (let offset = 0; offset < 18; offset++) {
    const start = new Date(Date.UTC(2025, 8 + offset, 1));
    const date = new Date(
      Date.UTC(
        start.getUTCFullYear(),
        start.getUTCMonth(),
        1 + ((8 - start.getUTCDay()) % 7),
      ),
    )
      .toISOString()
      .slice(0, 10);
    const month = date.slice(0, 7);
    const view = await payroll(admin, month);
    const sheetResponse = await admin.request.get("/api/attendance/work", {
      params: { employeeNo, date },
    });
    expect(sheetResponse.ok(), await sheetResponse.text()).toBeTruthy();
    const sheet = (await sheetResponse.json()) as WorkSheet;
    if (
      !view.monthlySalary ||
      view.statement ||
      view.afterRetirementMonth ||
      view.insuranceNotices?.length ||
      view.benefits.length ||
      sheet.plans.length ||
      sheet.closedAt ||
      sheet.month.some((day) => day.events.length)
    )
      continue;
    const fix = randomUUID();
    await post(admin, "/api/attendance/work", {
      type: "assign",
      id: randomUUID(),
      employeeNo,
      plan: {
        from: date,
        to: date,
        weekdays: [1],
        daysOff: [],
        start: "09:00",
        end: "17:00",
        breakStart: null,
        breakEnd: null,
      },
    });
    await post(employee, "/api/attendance/work", {
      type: "request",
      id: fix,
      day: date,
      reason: "사회보험 합성 검증",
      entries: [
        { time: "09:00", kind: "IN" },
        { time: "17:00", kind: "OUT" },
      ],
    });
    await post(admin, "/api/attendance/work", {
      type: "decide",
      employeeNo,
      id: fix,
      approve: true,
    });
    const completed = await admin.request.get("/api/attendance/work", {
      params: { employeeNo, date },
    });
    const closed = (await completed.json()) as WorkSheet;
    expect(closed.canClose).toBe(true);
    await post(admin, "/api/attendance/work", {
      type: "close",
      employeeNo,
      month,
      version: closed.version,
    });
    return { month, salary: BigInt(view.monthlySalary.replace(/\.0+$/, "")) };
  }
  throw new Error("사회보험 검증용 미사용 귀속월을 찾지 못했습니다.");
}

test("사회보험 예상, 월 고지, 추가공제와 반환을 실제 급여 명세에서 검증한다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const workerContext = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  const worker = await workerContext.newPage();

  try {
    await signInWithPassword(page, "hr-admin");
    await signInWithPassword(worker, "purchase-user");
    await expect(page).toHaveURL("/");
    await expect(worker).toHaveURL("/");
    const { month, salary } = await closeUnusedMonth(page, worker);
    const prior = new Date(month + "-01T00:00:00Z");
    prior.setUTCMonth(prior.getUTCMonth() - 1);
    const sourceMonth = prior.toISOString().slice(0, 7);
    const code = randomUUID().slice(0, 8).toUpperCase();
    const pensionCode = "PEN_" + code;
    const healthCode = "HEALTH_" + code;
    for (const [itemCode, name] of [
      [pensionCode, "국민연금 검사"],
      [healthCode, "건강보험 검사"],
    ]) {
      await post(page, "/api/payroll", {
        action: "saveItem",
        employeeNo,
        code: itemCode,
        name,
        kind: "statutoryDeduction",
        enabled: true,
        rowVersion: null,
      });
    }
    const forbidden = await request(worker, "/api/payroll/insurance-estimate", {
      month: "2026-11",
      pensionMonthlyIncome: "3500000",
      healthMonthlyRemuneration: "3000000",
      employmentMonthlyRemuneration: "4000000",
    });
    expect(forbidden.status()).toBe(403);
    expect(
      (
        await worker.request.get("/api/payroll", {
          params: { mode: "manage", employeeNo, month },
        })
      ).status(),
    ).toBe(403);

    await page.goto("/payroll");
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    await button("사회보험 예상액").click();
    const estimate = page.getByRole("region", {
      name: "사회보험 예상액",
      exact: true,
    });
    await estimate.getByLabel("보험료 귀속월").fill("2026-11");
    await estimate.getByLabel("국민연금 기준소득월액(원)").fill("3500000");
    await estimate.getByLabel("건강보험 보수월액(원)").fill("3000000");
    await estimate.getByLabel("고용보험 월평균보수(원)").fill("4000000");
    await button("보험 예상액 조회").click();
    const forecast = page.getByRole("region", {
      name: "근로자 부담 예상액",
      exact: true,
    });
    await expect(
      forecast.getByText("324,270 KRW", { exact: true }),
    ).toBeVisible();
    await expect(
      forecast.getByText("14,170 KRW", { exact: true }),
    ).toBeVisible();
    await estimate.getByLabel("건강보험 보수월액(원)").fill("3100000");
    await expect(forecast).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(390);

    await button("급여 처리").click();
    await page.getByLabel("귀속월", { exact: true }).fill(month);
    await page.getByLabel("사번", { exact: true }).fill(employeeNo);
    await button("조회").click();
    await page
      .locator("summary")
      .filter({ hasText: /^사회보험 월 고지$/ })
      .click();
    const noticeForm = page.getByRole("group", {
      name: "근로자 고지액 등록/수정",
    });
    const kind = page.getByRole("combobox", { name: "사회보험 구분" });
    const confirm = noticeForm.getByRole("checkbox", {
      name: "공단 고지와 근로자 부담 정산 근거를 확인했습니다.",
    });
    const notice = async (
      scheme: string,
      ordinary: string,
      adjustment: string,
      direction: string,
      reference: string,
    ) => {
      await kind.selectOption(scheme);
      await noticeForm.getByLabel("고지 보험기준액(원)").fill("3000000");
      await noticeForm.getByLabel("당월 근로자 고지액(원)").fill(ordinary);
      await noticeForm.getByLabel("공단 고지 근거").fill(reference);
      await button("정산 내역 추가").click();
      await noticeForm.getByLabel("정산 대상월").fill(sourceMonth);
      await noticeForm
        .getByRole("combobox", { name: "정산 구분" })
        .selectOption(direction);
      await noticeForm.getByLabel("정산 금액(원)").fill(adjustment);
      await noticeForm
        .getByLabel("정산 근거", { exact: true })
        .fill("정산 증빙 " + reference);
      await expect(button("사회보험 고지 저장")).toBeDisabled();
      await confirm.check();
      await button("사회보험 고지 저장").click();
      await expect(
        page.getByText("사회보험 고지를 저장했습니다.", { exact: true }),
      ).toBeVisible();
    };
    await notice("pension", "100000", "150000", "refund", "국민연금 월 고지");
    await notice("health", "90000", "20000", "additional", "건강보험 월 고지");
    const notices = (await payroll(page, month)).insuranceNotices ?? [];
    const oldPension = notices.find((row) => row.kind === "pension")!;
    const health = notices.find((row) => row.kind === "health")!;
    expect(oldPension.totalAmount).toBe("-50000");
    expect(health.totalAmount).toBe("110000");

    const pensionUpdate = {
      action: "saveInsuranceNotice",
      requestId: randomUUID(),
      employeeNo,
      month,
      kind: "pension",
      rowVersion: oldPension.rowVersion,
      basisAmount: oldPension.basisAmount,
      ordinaryAmount: "100000",
      adjustments: oldPension.adjustments,
      reference: "국민연금 정정 고지",
      confirmed: true,
    };
    await post(page, "/api/payroll", pensionUpdate);
    expect(
      (
        await request(page, "/api/payroll", {
          ...pensionUpdate,
          requestId: randomUUID(),
        })
      ).status(),
    ).toBe(409);
    expect(
      (
        await request(worker, "/api/payroll", {
          ...pensionUpdate,
          requestId: randomUUID(),
        })
      ).status(),
    ).toBe(403);

    await page.getByLabel("지급일", { exact: true }).fill(month + "-28");
    const pensionSelect = page.getByRole("combobox", {
      name: "국민연금 공제 항목",
    });
    const healthSelect = page.getByRole("combobox", {
      name: "건강보험 공제 항목",
    });
    await pensionSelect.selectOption(pensionCode);
    await expect(
      healthSelect.locator("option[value='" + pensionCode + "']"),
    ).toHaveAttribute("disabled", "");
    await healthSelect.selectOption(healthCode);
    await button("급여 계산").click();
    await expect(
      page.getByRole("alert").filter({ hasText: /사회보험 고지가 변경/ }),
    ).toBeVisible();
    await expect(
      page.getByText(/국민연금 정정 고지/, { exact: false }),
    ).toBeVisible();
    const latest = (await payroll(page, month)).insuranceNotices ?? [];
    const revised = latest.find((row) => row.kind === "pension")!;
    const duplicateDeduction = await request(page, "/api/payroll", {
      action: "calculate",
      requestId: randomUUID(),
      employeeNo,
      month,
      payDate: month + "-28",
      rowVersion: null,
      statutoryVerification: "",
      amounts: [],
      insurance: [
        { noticeId: revised.id, itemCode: pensionCode },
        { noticeId: health.id, itemCode: pensionCode },
      ],
    });
    expect(duplicateDeduction.status()).toBe(422);
    await pensionSelect.selectOption(pensionCode);
    await button("급여 계산").click();
    const review = page.getByRole("region", {
      name: "급여명세서",
      exact: true,
    });
    await expect(
      review.getByRole("heading", { name: "계산 결과 검토" }),
    ).toBeVisible();
    await expect(
      review.getByText("-50,000 KRW", { exact: true }),
    ).toBeVisible();
    await expect(
      review.getByText("110,000 KRW", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "사회보험 적용 근거" }),
    ).toContainText("국민연금 정정 고지");
    await expect(button("급여 확정")).toBeDisabled();
    await page
      .getByRole("checkbox", {
        name: "지급일, 지급/공제액 및 법정 공제 여부를 확인했습니다.",
      })
      .check();
    await button("급여 확정").click();
    await expect(
      review.getByRole("heading", { name: "급여명세서" }),
    ).toBeVisible();
    expect(
      (
        await request(page, "/api/payroll", {
          ...pensionUpdate,
          requestId: randomUUID(),
          rowVersion: revised.rowVersion,
        })
      ).status(),
    ).toBe(409);

    await worker.goto("/payroll");
    await worker.getByLabel("귀속월", { exact: true }).fill(month);
    await worker.getByRole("button", { name: "조회", exact: true }).click();
    const statement = worker.getByRole("region", {
      name: "급여명세서",
      exact: true,
    });
    await expect(statement).toContainText(
      (salary - 60000n).toLocaleString("ko-KR") + " KRW",
    );
    await expect(statement).toContainText("반환");
    await expect(statement).toContainText("사회보험 고지 반영");
    await expect(
      statement.getByText(/국민연금 정정 고지|정산 증빙/),
    ).toHaveCount(0);
    await expect(
      worker.getByRole("button", { name: "사회보험 예상액" }),
    ).toHaveCount(0);
    expect(
      await worker.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(390);
  } finally {
    await workerContext.close();
  }
});
