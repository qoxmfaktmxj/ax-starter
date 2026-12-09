import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { signInWithPassword } from "./login";

test("의무시간대 중간의 미근무 1분을 일자와 시각으로 표시한다", async ({
  page,
  browser,
  baseURL,
}) => {
  const employeeContext = await browser.newContext({ baseURL });
  try {
    const employee = await employeeContext.newPage();
    await signInWithPassword(page, "org-manager");
    await expect(page).toHaveURL("/");
    await signInWithPassword(employee, "purchase-user");
    await expect(employee).toHaveURL("/");
    const headers = { Origin: new URL(page.url()).origin };
    const day = "2025-06-10",
      person = "E007",
      id = randomUUID();
    const assigned = await page.request.post("/api/attendance/regimes", {
      headers,
      data: {
        requestId: randomUUID(),
        employeeNo: person,
        assignment: {
          kind: "SELECTIVE_STANDARD",
          from: "2025-06-09",
          to: "2025-06-15",
          workRulesRef: "가상 규정 06",
          agreementRef: "가상 서면합의 06",
          agreementDate: "2025-06-02",
          eligibilityConfirmed: true,
          standardDayMinutes: 480,
          agreedTotalMinutes: 480,
          coreWindow: { start: "10:00", end: "15:00" },
          days: [
            {
              date: day,
              start: "09:00",
              end: "18:00",
              breakStart: "12:00",
              breakEnd: "13:00",
            },
          ],
        },
      },
    });
    expect(assigned.ok(), await assigned.text()).toBe(true);
    const apply = await employee.request.post("/api/attendance/work", {
      headers,
      data: {
        type: "request",
        id,
        day,
        reason: "가상 현장 기록",
        entries: [
          { kind: "IN", time: "09:00" },
          { kind: "BREAK", time: "11:17" },
          { kind: "RESUME", time: "11:18" },
          { kind: "BREAK", time: "12:00" },
          { kind: "RESUME", time: "13:00" },
          { kind: "OUT", time: "18:00" },
        ],
      },
    });
    expect(apply.ok(), await apply.text()).toBe(true);
    const approved = await page.request.post("/api/attendance/work", {
      headers,
      data: { type: "decide", id, employeeNo: person, approve: true },
    });
    expect(approved.ok(), await approved.text()).toBe(true);
    await employee.goto("/work-regimes");
    await employee
      .getByRole("button", { name: /2025-06-09 ~ 2025-06-15/ })
      .click();
    await expect(
      employee.getByRole("region", { name: "정산 예외", exact: true }),
    ).toContainText("11:17 ~ 11:18");
  } finally {
    await employeeContext.close();
  }
});

test("관리자가 월 경계의 탄력근로를 배정/정산하고 직원이 확정값을 조회한다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const employeeContext = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  const employee = await employeeContext.newPage();
  const employeeNo = "E007";
  const first = "2024-09-30";
  const second = "2024-10-04";
  async function post(actor: Page, url: string, body: object) {
    const response = await actor.request.post(url, {
      headers: { Origin: baseURL! },
      data: body,
    });
    expect(response.ok(), await response.text()).toBe(true);
  }
  try {
    await signInWithPassword(page, "org-manager");
    await expect(page).toHaveURL("/");
    await page.goto("/work-regimes");
    const manage = page.getByRole("button", {
      name: "사원 배정과 정산",
      exact: true,
    });
    await manage.focus();
    await expect(manage).toBeFocused();
    await manage.press("Enter");
    await page
      .getByRole("combobox", { name: "소속 사원", exact: true })
      .selectOption(employeeNo);
    await page
      .getByRole("button", { name: "근로시간제 배정", exact: true })
      .click();
    const form = page.getByRole("region", {
      name: "근로시간제 배정",
      exact: true,
    });
    await expect(
      form.getByLabel("표준 1일 근로시간(분)", { exact: true }),
    ).toBeVisible();
    const kind = form.getByLabel("근로시간제 유형", { exact: true });
    await kind.selectOption("FLEXIBLE_6_MONTH");
    await expect(
      form.getByLabel("근무계획 통보일", { exact: true }),
    ).toBeVisible();
    await kind.selectOption("FLEXIBLE_2_WEEK");
    await expect(
      form.getByLabel("표준 1일 근로시간(분)", { exact: true }),
    ).toHaveCount(0);
    await expect(
      form.getByLabel("근무계획 통보일", { exact: true }),
    ).toHaveCount(0);
    await form.getByLabel("시작일", { exact: true }).fill(first);
    await form.getByLabel("종료일", { exact: true }).fill("2024-10-06");
    await form
      .getByLabel("취업규칙 근거", { exact: true })
      .fill("가상 취업규칙 V1");
    await form
      .getByLabel("임금보전 근거", { exact: true })
      .fill("가상 임금보전 기록");
    await form
      .getByRole("checkbox", {
        name: "대상 사원의 적용 요건을 확인했습니다.",
        exact: true,
      })
      .check();
    const weekdays = form.getByRole("group", { name: "계획 요일" });
    await weekdays.getByRole("checkbox", { name: "월", exact: true }).check();
    await weekdays.getByRole("checkbox", { name: "금", exact: true }).check();
    await form.getByLabel("반복 근무 시작", { exact: true }).fill("09:00");
    await form.getByLabel("반복 근무 종료", { exact: true }).fill("18:00");
    await form.getByLabel("반복 휴게 시작", { exact: true }).fill("12:00");
    await form.getByLabel("반복 휴게 종료", { exact: true }).fill("13:00");
    await form
      .getByRole("button", { name: "반복 계획 적용", exact: true })
      .click();
    await expect(
      form.getByRole("row").filter({ hasText: first }),
    ).toBeVisible();
    await form
      .getByLabel("계획 조회 월", { exact: true })
      .selectOption("2024-10");
    await expect(
      form.getByRole("row").filter({ hasText: second }),
    ).toBeVisible();
    await form.getByRole("button", { name: "배정 저장", exact: true }).click();
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "근로시간제를 배정했습니다." }),
    ).toBeVisible();

    await signInWithPassword(employee, "purchase-user");
    await expect(employee).toHaveURL("/");
    await employee.goto("/work-regimes");
    await expect(
      employee.getByRole("button", { name: "사원 배정과 정산", exact: true }),
    ).toHaveCount(0);
    await employee
      .getByRole("button", { name: new RegExp("탄력근로.*" + first) })
      .click();
    const self = employee.getByRole("region", {
      name: "기간 정산",
      exact: true,
    });
    await expect(
      self.getByText("예외 확인 필요", { exact: true }),
    ).toBeVisible();
    await expect(
      employee.getByRole("button", { name: "기간 정산 확정", exact: true }),
    ).toHaveCount(0);

    for (const [day, starts] of [
      [first, "10:00"],
      [second, "09:00"],
    ]) {
      const id = randomUUID();
      await post(employee, "/api/attendance/work", {
        type: "request",
        id,
        day,
        reason: "가상 시각 확인",
        entries: [
          { kind: "IN", time: starts },
          { kind: "BREAK", time: "12:00" },
          { kind: "RESUME", time: "13:00" },
          { kind: "OUT", time: "18:00" },
        ],
      });
      await post(page, "/api/attendance/work", {
        type: "decide",
        employeeNo,
        id,
        approve: true,
      });
    }
    await page.getByRole("button", { name: "새로고침", exact: true }).click();
    const review = page.getByRole("region", { name: "기간 정산", exact: true });
    await expect(
      review.getByText("확정 검토 가능", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "기간 정산 확정", exact: true })
      .click();
    await page
      .getByRole("button", { name: "기간 확정 실행", exact: true })
      .click();
    await expect(review.getByText(/기간 확정 완료/)).toBeVisible();
    await employee
      .getByRole("button", { name: "새로고침", exact: true })
      .click();
    await expect(self.getByText(/기간 확정 완료/)).toBeVisible();
    const daily = employee.getByRole("region", { name: "일별 계획과 실제" });
    await expect(
      daily.getByRole("gridcell", { name: first, exact: true }),
    ).toBeVisible();
    await employee
      .getByLabel("일별 내역 조회 월", { exact: true })
      .selectOption("2024-10");
    await expect(
      daily.getByRole("gridcell", { name: second, exact: true }),
    ).toBeVisible();
  } finally {
    await employeeContext.close();
  }
});

test("선택근로 시간대 예외는 근로시간과 검토 근거를 함께 확정한다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const employeeContext = await browser.newContext({ baseURL });
  const employee = await employeeContext.newPage();
  const employeeNo = "E007";
  const first = "2024-11-04";
  const issue = "기록상 선택근무 합의 시간대를 벗어나 근로 여부를 검토하세요.";
  const memo = "가상 조치 확인번호 QA-OPS-41";
  const payroll = "가상 급여 검토번호 QA-PAY-41";
  try {
    await signInWithPassword(page, "org-manager");
    await expect(page).toHaveURL("/");
    await page.goto("/work-regimes");
    await page
      .getByRole("button", { name: "사원 배정과 정산", exact: true })
      .click();
    await page
      .getByRole("combobox", { name: "소속 사원", exact: true })
      .selectOption(employeeNo);
    await page
      .getByRole("button", { name: "근로시간제 배정", exact: true })
      .click();
    const form = page.getByRole("region", {
      name: "근로시간제 배정",
      exact: true,
    });
    await form.getByLabel("시작일", { exact: true }).fill(first);
    await form.getByLabel("종료일", { exact: true }).fill("2024-11-10");
    await form
      .getByLabel("취업규칙 근거", { exact: true })
      .fill("가상 선택근로 규칙");
    await form
      .getByLabel("근로자대표 합의 근거", { exact: true })
      .fill("가상 대표 합의서 QA-41");
    await form.getByLabel("합의일", { exact: true }).fill("2024-11-01");
    await form
      .getByRole("checkbox", {
        name: "대상 사원의 적용 요건을 확인했습니다.",
        exact: true,
      })
      .check();
    await form
      .getByLabel("합의 기간 총 근로시간(분)", { exact: true })
      .fill("480");
    await form.getByLabel("표준 1일 근로시간(분)", { exact: true }).fill("480");
    await form.getByLabel("선택 가능시간 시작", { exact: true }).fill("09:00");
    await form.getByLabel("선택 가능시간 종료", { exact: true }).fill("19:00");
    await form
      .getByRole("group", { name: "계획 요일" })
      .getByRole("checkbox", { name: "월", exact: true })
      .check();
    await form.getByLabel("반복 근무 시작", { exact: true }).fill("09:00");
    await form.getByLabel("반복 근무 종료", { exact: true }).fill("18:00");
    await form.getByLabel("반복 휴게 시작", { exact: true }).fill("12:00");
    await form.getByLabel("반복 휴게 종료", { exact: true }).fill("13:00");
    await form
      .getByRole("button", { name: "반복 계획 적용", exact: true })
      .click();
    await form.getByRole("button", { name: "배정 저장", exact: true }).click();
    const review = page.getByRole("region", { name: "기간 정산", exact: true });
    const resolve = review.getByRole("button", {
      name: "예외 검토 후 기간 확정",
      exact: true,
    });
    await expect(
      review.getByText("예외 확인 필요", { exact: true }),
    ).toBeVisible();
    await expect(resolve).toHaveCount(0);

    await signInWithPassword(employee, "purchase-user");
    await expect(employee).toHaveURL("/");
    const id = randomUUID();
    const requested = await employee.request.post("/api/attendance/work", {
      headers: { Origin: baseURL! },
      data: {
        type: "request",
        id,
        day: first,
        reason: "가상 출근 시각 확인",
        entries: [
          { kind: "IN", time: "08:30" },
          { kind: "BREAK", time: "12:00" },
          { kind: "RESUME", time: "13:00" },
          { kind: "OUT", time: "18:00" },
        ],
      },
    });
    expect(requested.ok(), await requested.text()).toBe(true);
    const approved = await page.request.post("/api/attendance/work", {
      headers: { Origin: baseURL! },
      data: { type: "decide", employeeNo, id, approve: true },
    });
    expect(approved.ok(), await approved.text()).toBe(true);
    await page.getByRole("button", { name: "새로고침", exact: true }).click();
    await expect(review.getByText(issue, { exact: false })).toBeVisible();
    await resolve.click();
    const proof = review.getByRole("form", {
      name: "예외 검토 후 기간 확정",
      exact: true,
    });
    await proof.getByRole("checkbox", { name: issue, exact: true }).check();
    await proof.getByLabel("조치 근거", { exact: true }).fill(memo);
    await proof.getByLabel("급여 검토 근거", { exact: true }).fill(payroll);
    await proof
      .getByRole("button", { name: "검토 근거 저장 및 확정", exact: true })
      .click();
    await expect(review.getByText(/기간 확정 완료/)).toBeVisible();
    await expect(review.getByText(memo, { exact: true })).toBeVisible();
    await expect(review.getByText(payroll, { exact: true })).toBeVisible();
    await employee.goto("/work-regimes");
    await employee
      .getByRole("button", { name: new RegExp("선택근로.*" + first) })
      .click();
    const personal = employee.getByRole("region", {
      name: "기간 정산",
      exact: true,
    });
    await expect(personal.getByText(/기간 확정 완료/)).toBeVisible();
    await expect(personal.getByText(issue, { exact: false })).toBeVisible();
    await expect(personal.getByText(memo, { exact: true })).toHaveCount(0);
    await expect(personal.getByText(payroll, { exact: true })).toHaveCount(0);
  } finally {
    await employeeContext.close();
  }
});
