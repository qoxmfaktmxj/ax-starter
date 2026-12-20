import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import ExcelJS from "exceljs";
import { Pool } from "pg";
import type { WorkSheet } from "../../packages/contracts/day-work";
import type { FinanceReports } from "../../packages/contracts/finance";
import type {
  PayrollRegister,
  PayrollPayout,
  PayrollView,
} from "../../packages/contracts/payroll";
import { signInWithPassword } from "./login";

const employeeNo = "E007";

function isolatedDatabase() {
  if (process.env.APP_PROFILE !== "test")
    throw new Error(
      "APP_PROFILE=test is required for historical payroll fixtures",
    );
  const explicit = process.env.E2E_DATABASE_URL;
  const source = explicit ?? process.env.DATABASE_URL;
  if (!source)
    throw new Error("Set E2E_DATABASE_URL to the isolated web ax_e2e database");
  const url = new URL(source);
  const validHost = ["test-db", "127.0.0.1", "localhost", "[::1]"].includes(
    url.hostname,
  );
  if (
    !explicit &&
    url.hostname === "test-db" &&
    url.pathname === "/ax_integration"
  )
    url.pathname = "/ax_e2e";
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !validHost ||
    url.pathname !== "/ax_e2e" ||
    url.search ||
    url.hash
  )
    throw new Error(
      "Payroll fixtures require an isolated, allowlisted ax_e2e database",
    );
  if (!explicit && url.hostname !== "test-db")
    throw new Error(
      "Set E2E_DATABASE_URL explicitly for a host-mapped test database",
    );
  return new Pool({
    connectionString: url.href,
    max: 1,
    statement_timeout: 5000,
  });
}

async function post<T>(page: Page, url: string, data: object) {
  const response = await page.request.post(url, {
    headers: { origin: new URL(page.url()).origin },
    data,
  });
  expect(response.ok(), (await response.text()).slice(0, 250)).toBeTruthy();
  return (await response.json()) as T;
}

async function salaryForUnusedPeriod(
  admin: Page,
  employeeNo: string,
  date: string,
  month: string,
) {
  const work = await admin.request.get("/api/attendance/work", {
    params: { employeeNo, date },
  });
  expect(work.ok(), await work.text()).toBeTruthy();
  const sheet = (await work.json()) as WorkSheet;
  if (
    sheet.plans.length ||
    sheet.closedAt ||
    sheet.month.some((day) => day.events.length)
  )
    return null;
  const payroll = await admin.request.get("/api/payroll", {
    params: { mode: "manage", employeeNo, month },
  });
  expect(payroll.ok(), await payroll.text()).toBeTruthy();
  const view = (await payroll.json()) as Extract<
    PayrollView,
    { mode: "manage" }
  >;
  return view.statement ||
    view.benefits.length ||
    view.afterRetirementMonth ||
    !view.monthlySalary
    ? null
    : Number(view.monthlySalary);
}

async function availablePeriod(admin: Page, selected = [employeeNo]) {
  for (let i = 0; i < 20; i++) {
    const initial = new Date(Date.UTC(2025, i, 1));
    const month = initial.toISOString().slice(0, 7);
    const date = new Date(
      Date.UTC(
        initial.getUTCFullYear(),
        initial.getUTCMonth(),
        1 + ((8 - initial.getUTCDay()) % 7),
      ),
    )
      .toISOString()
      .slice(0, 10);
    const salaries = await Promise.all(
      selected.map((no) => salaryForUnusedPeriod(admin, no, date, month)),
    );
    const [salary] = salaries;
    if (salary && salaries.every(Boolean)) return { month, date, salary };
  }
  throw new Error("No unused month for synthetic payroll employees");
}

async function closeAttendance(
  admin: Page,
  employee: Page,
  employeeNo: string,
  date: string,
  month: string,
) {
  const corrId = randomUUID();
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
    id: corrId,
    day: date,
    reason: "합성 월마감 타각 보완",
    entries: [
      { time: "09:00", kind: "IN" },
      { time: "17:00", kind: "OUT" },
    ],
  });
  await post(admin, "/api/attendance/work", {
    type: "decide",
    id: corrId,
    employeeNo,
    approve: true,
  });
  const response = await admin.request.get("/api/attendance/work", {
    params: { employeeNo, date },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
  const sheet = (await response.json()) as WorkSheet;
  expect(sheet.canClose).toBe(true);
  expect(sheet.monthly).toMatchObject({ planned: 480, worked: 480 });
  await post(admin, "/api/attendance/work", {
    type: "close",
    employeeNo,
    month,
    version: sheet.version,
  });
}
test("실서버에서 근태와 복리후생을 급여에 반영하고 회계 전표와 본인 명세를 조회한다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const database = isolatedDatabase();
  const employeeContext = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  const financeContext = await browser.newContext({ baseURL });
  const employee = await employeeContext.newPage();
  const finance = await financeContext.newPage();
  try {
    await signInWithPassword(page, "hr-admin");
    await signInWithPassword(employee, "purchase-user");
    await expect(page).toHaveURL("/");
    await expect(employee).toHaveURL("/");
    const { month, date, salary } = await availablePeriod(page);
    const payrollParams = { mode: "self", month };
    const denied = await employee.request.get("/api/payroll", {
      params: { mode: "manage", month, employeeNo },
    });
    expect(denied.status()).toBe(403);
    expect(
      await (
        await employee.request.get("/api/payroll", { params: payrollParams })
      ).json(),
    ).toMatchObject({ mode: "self", statement: null });

    await closeAttendance(page, employee, employeeNo, date, month);

    const lookup = await database.query<{ id: string; org_id: string }>(
      "select id, org_id from employees where employee_no = $1 and deleted_at is null",
      [employeeNo],
    );
    expect(lookup.rowCount).toBe(1);
    const subject = lookup.rows[0];
    const code = "PAY_" + randomUUID().slice(0, 8).toUpperCase();
    const benefitName = "급여 통합 지원 " + code;
    const policy = await post<{ id: string }>(page, "/api/benefits/policies", {
      requestId: randomUUID(),
      id: null,
      rowVersion: null,
      orgId: subject.org_id,
      code,
      name: benefitName,
      limitAmount: 30000,
      startsOn: month + "-01",
      endsOn: "2099-12-31",
      active: true,
      payrollKind: "earning",
    });
    const benefitId = randomUUID();
    // 과거 급여월에 해당하는 합성 신청을 같은 격리 DB에 준비한다.
    const inserted = await database.query(
      `insert into benefit_requests (id,policy_id,policy_version,benefit_name,employee_id,org_id,limit_amount,amount,description,payroll_kind,submitted_at)
       select $1,id,row_version,name,$2,org_id,limit_amount,25000,$3,payroll_kind,$4::timestamptz
       from benefit_policies where id = $5 and code = $6`,
      [
        benefitId,
        subject.id,
        "가상 과거 신청",
        month + "-01T10:00:00+09:00",
        policy.id,
        code,
      ],
    );
    expect(inserted.rowCount).toBe(1);
    await post(page, "/api/benefits/" + benefitId + "/decision", {
      requestId: randomUUID(),
      rowVersion: 1,
      decision: "APPROVED",
      approvedAmount: 20000,
      payrollMonth: month,
    });

    await post(page, "/api/payroll", {
      action: "saveItem",
      requestId: randomUUID(),
      employeeNo,
      code,
      name: "가상 소득세 " + code,
      kind: "statutoryDeduction",
      enabled: true,
      rowVersion: null,
    });
    await page.goto("/payroll");
    await page.getByLabel("귀속월", { exact: true }).fill(month);
    await page.getByLabel("사번", { exact: true }).fill(employeeNo);
    await page.getByRole("button", { name: "조회", exact: true }).click();
    await expect(page.getByText(new RegExp(benefitName))).toBeVisible();
    await page.getByLabel("지급일", { exact: true }).fill(month + "-25");
    await page
      .getByLabel("법정 공제 검증 근거", { exact: true })
      .fill("가상 확인 자료 v1");
    await page.getByRole("button", { name: "항목 추가", exact: true }).click();
    await page
      .getByRole("combobox", { name: "급여 항목 1" })
      .selectOption(code);
    await page.getByLabel("금액(원)", { exact: true }).fill("5000");
    await page
      .getByLabel("산정 근거", { exact: true })
      .fill("가상 검증 공제액");
    await page.getByRole("button", { name: "급여 계산", exact: true }).click();
    const reviewed = page.getByRole("region", {
      name: "급여명세서",
      exact: true,
    });
    await expect(reviewed).toContainText(
      (salary + 15000).toLocaleString("ko-KR"),
    );
    await expect(reviewed).toContainText("480분");
    expect(
      await (
        await employee.request.get("/api/payroll", { params: payrollParams })
      ).json(),
    ).toMatchObject({ mode: "self", statement: null });
    await page
      .getByRole("checkbox", {
        name: "지급일, 지급/공제액 및 법정 공제 여부를 확인했습니다.",
      })
      .check();
    await page.getByRole("button", { name: "급여 확정", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "급여명세서", exact: true }),
    ).toBeVisible();

    await employee.goto("/payroll");
    await employee.getByLabel("귀속월", { exact: true }).fill(month);
    await employee.getByRole("button", { name: "조회", exact: true }).click();
    const payslip = employee.getByRole("region", {
      name: "급여명세서",
      exact: true,
    });
    await expect(payslip).toContainText(benefitName);
    await expect(payslip).toContainText(
      (salary + 15000).toLocaleString("ko-KR"),
    );
    await expect(
      employee.getByRole("button", { name: "급여 확정", exact: true }),
    ).toHaveCount(0);

    await signInWithPassword(finance, "finance-manager");
    await expect(finance).toHaveURL("/");
    const end = new Date(
      Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0),
    )
      .toISOString()
      .slice(0, 10);
    const ledger = await finance.request.get("/api/finance/reports", {
      params: { from: month + "-01", to: end },
    });
    expect(ledger.ok(), await ledger.text()).toBeTruthy();
    const rows = ((await ledger.json()) as FinanceReports).ledger.filter(
      (row) => row.description === month + " 급여 확정",
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accountCode: "5100",
          debit: String(salary + 20000),
          credit: "0",
        }),
        expect.objectContaining({
          accountCode: "2200",
          debit: "0",
          credit: String(salary + 15000),
        }),
        expect.objectContaining({
          accountCode: "2300",
          debit: "0",
          credit: "5000",
        }),
      ]),
    );
  } finally {
    await database.end();
    await employeeContext.close();
    await financeContext.close();
  }
});

test("실서버 월 급여대장에서 두 사원의 급여를 확정하고 지급 대사표를 내려받는다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const contexts = await Promise.all([
    browser.newContext({ baseURL }),
    browser.newContext({ baseURL }),
  ]);
  try {
    const [first, second] = await Promise.all(
      contexts.map((context) => context.newPage()),
    );
    await signInWithPassword(page, "hr-admin");
    await signInWithPassword(first, "purchase-user");
    await signInWithPassword(second, "purchase-buyer");
    await expect(page).toHaveURL("/");
    await expect(first).toHaveURL("/");
    await expect(second).toHaveURL("/");
    const people = [
      [first, employeeNo],
      [second, "E008"],
    ] as const;
    const { month, date } = await availablePeriod(
      page,
      people.map(([, no]) => no),
    );
    const list = await page.request.get("/api/payroll/register", {
      params: { month },
    });
    expect(list.ok(), await list.text()).toBeTruthy();
    const { organizations } = (await list.json()) as PayrollRegister;
    const orgId = organizations.find((org) => org.name === "가상조직A")?.id;
    expect(orgId).toBeTruthy();
    for (const [person, no] of people) {
      await closeAttendance(page, person, no, date, month);
      await post(page, "/api/payroll", {
        action: "calculate",
        requestId: randomUUID(),
        employeeNo: no,
        month,
        payDate: month + "-25",
        rowVersion: null,
        statutoryVerification: "가상 외부 검증표 확인",
        amounts: [],
      });
      const denied = await person.request.get("/api/payroll/register", {
        params: { month },
      });
      expect(denied.status()).toBe(403);
      const own = await person.request.get("/api/payroll", {
        params: { mode: "self", month },
      });
      expect(await own.json()).toMatchObject({ mode: "self", statement: null });
    }
    await page.goto("/payroll");
    await page
      .getByRole("button", { name: "월 급여대장", exact: true })
      .click();
    await page.getByLabel("귀속월", { exact: true }).fill(month);
    await page
      .getByRole("combobox", { name: "조직", exact: true })
      .selectOption(orgId!);
    await page.getByRole("checkbox", { name: "근태 마감 사원만" }).check();
    await page.getByRole("button", { name: "조회", exact: true }).click();
    const register = page.getByRole("region", {
      name: "월 급여대장",
      exact: true,
    });
    await expect(register.locator("summary")).toHaveCount(2);
    await expect(register.locator("summary").first()).toHaveCSS(
      "height",
      "28px",
    );
    await expect(
      register.locator("summary").first().locator(".payrollRegisterAmount"),
    ).toHaveCount(3);
    await expect(register.locator(".payrollRegisterHead")).toHaveCSS(
      "background-color",
      "rgb(0, 143, 212)",
    );
    for (const [, no] of people) {
      const details = register
        .locator("details")
        .filter({ has: page.locator("summary").filter({ hasText: no }) });
      await details.locator("summary").click();
      await expect(
        details.getByText("가상 외부 검증표 확인", { exact: false }),
      ).toBeVisible();
      await details
        .getByRole("checkbox", {
          name: "이 사원의 지급/공제 내역을 검토했습니다.",
        })
        .check();
    }
    await register
      .getByRole("button", { name: "2명 급여 일괄 확정", exact: true })
      .click();
    await expect(
      page.getByText("2명의 급여를 확정했습니다.", { exact: true }),
    ).toBeVisible();
    await expect(
      register.locator("summary").filter({ hasText: "확정" }),
    ).toHaveCount(2);
    for (const [person, no] of people) {
      const own = await person.request.get("/api/payroll", {
        params: { mode: "self", month },
      });
      expect(await own.json()).toMatchObject({
        mode: "self",
        statement: { status: "finalized", employeeNo: no },
      });
    }
    await register
      .getByRole("button", { name: "급여 지급 대사", exact: true })
      .click();
    const payout = page.getByRole("region", {
      name: "급여 지급 대사",
      exact: true,
    });
    const details = payout.getByRole("region", { name: "사원별 지급 대사" });
    await expect(details.getByRole("row")).toHaveCount(3);
    for (const [, no] of people)
      await expect(
        details.getByRole("row").filter({ hasText: no }),
      ).toContainText(/JV-\d+/);
    const preview = await page.request.get("/api/payroll/payout", {
      params: { orgId: orgId!, month },
    });
    expect(preview.ok(), await preview.text()).toBeTruthy();
    const data = (await preview.json()) as PayrollPayout;
    expect(data.totals).toMatchObject({
      count: 2,
      unmatched: 0,
      ledgerPayable: data.totals.net,
    });
    await expect(
      payout
        .getByText(Number(data.totals.net).toLocaleString("ko-KR"), {
          exact: true,
        })
        .first(),
    ).toBeVisible();
    const denied = await first.request.get("/api/payroll/payout/content", {
      params: { orgId: orgId!, month, version: data.version },
    });
    expect(denied.status()).toBe(403);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      payout
        .getByRole("button", { name: "지급 대사표 다운로드", exact: true })
        .click(),
    ]);
    expect(download.suggestedFilename()).toBe(
      "payroll-reconciliation-" + month + ".xlsx",
    );
    const downloadedPath = await download.path();
    expect(downloadedPath).toBeTruthy();
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(downloadedPath!);
    const sheet = workbook.getWorksheet("급여 지급 대사표")!;
    expect(sheet.getCell("D6").value).toBe(Number(data.totals.net));
    expect(sheet.getCell("A9").value).toBe(employeeNo);
    expect(sheet.getCell("A10").value).toBe("E008");
    expect(sheet.getCell("G9").value).toBe(data.rows[0].journalNo);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

test("실서버 간이세액 조회에서 지급일 버전을 확인하고 사원 급여에 적용한다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const employeeContext = await browser.newContext({ baseURL });
  try {
    const employee = await employeeContext.newPage();
    await signInWithPassword(page, "hr-admin");
    await signInWithPassword(employee, "purchase-user");
    await expect(page).toHaveURL("/");
    await expect(employee).toHaveURL("/");
    const { month, date } = await availablePeriod(page);
    await closeAttendance(page, employee, employeeNo, date, month);
    const code = "NTS_" + randomUUID().slice(0, 8).toUpperCase();
    await post(page, "/api/payroll", {
      action: "saveItem",
      requestId: randomUUID(),
      employeeNo,
      code,
      name: "공식 예시 소득세 " + code,
      kind: "statutoryDeduction",
      enabled: true,
      rowVersion: null,
    });
    const guest = await employee.request.post("/api/payroll/withholding", {
      headers: { origin: new URL(employee.url()).origin },
      data: {
        payDate: "2026-03-01",
        inputs: {
          taxableMonthly: "3500000",
          familyCount: 4,
          eligibleChildren: 2,
          rate: 100,
          regularResidentMain: true,
        },
      },
    });
    expect(guest.status()).toBe(403);
    await page.goto("/payroll");
    await page
      .getByRole("button", { name: "근로소득 간이세액", exact: true })
      .click();
    const tab = page.getByRole("region", {
      name: "근로소득 간이세액",
      exact: true,
    });
    await tab.getByLabel("지급일", { exact: true }).fill("2026-02-28");
    await tab.getByLabel("과세 월급(원)", { exact: true }).fill("3500000");
    await tab.getByLabel("공제대상가족 수", { exact: true }).fill("4");
    await tab.getByLabel("적격 자녀 수", { exact: true }).fill("2");
    await tab.getByRole("checkbox", { name: /거주자의 주된 근무지/ }).check();
    await tab.getByLabel("과세 월급(원)", { exact: true }).fill("3500000.0");
    await expect(
      tab.getByRole("button", { name: "간이세액 조회", exact: true }),
    ).toBeDisabled();
    await tab.getByLabel("과세 월급(원)", { exact: true }).fill("3500000");
    await tab
      .getByRole("button", { name: "간이세액 조회", exact: true })
      .click();
    await expect(tab.getByText("20,180", { exact: true })).toBeVisible();
    await tab.getByLabel("지급일", { exact: true }).fill("2026-03-01");
    await tab
      .getByRole("button", { name: "간이세액 조회", exact: true })
      .click();
    await expect(tab.getByText("3,510", { exact: true })).toBeVisible();
    await expect(
      tab.getByRole("link", { name: "공식 세액표 XLSX" }),
    ).toHaveAttribute("href", /2026\.03\.01\.xlsx$/);

    await page.getByRole("button", { name: "급여 처리", exact: true }).click();
    await page.getByLabel("귀속월", { exact: true }).fill(month);
    await page.getByLabel("사번", { exact: true }).fill(employeeNo);
    await page.getByRole("button", { name: "조회", exact: true }).click();
    await page.getByLabel("지급일", { exact: true }).fill("2026-03-01");
    await page
      .locator("summary")
      .filter({ hasText: "공식 간이세액 반영" })
      .click();
    await page
      .getByRole("combobox", { name: /^소득세 반영 항목/ })
      .selectOption(code);
    await page.getByLabel("과세 월급(원)", { exact: true }).fill("1060000");
    await page.getByRole("checkbox", { name: /거주자의 주된 근무지/ }).check();
    await page
      .getByRole("button", { name: "간이세액 조회", exact: true })
      .click();
    await page
      .getByRole("button", { name: "조회 세액을 급여에 반영", exact: true })
      .click();
    await page.getByRole("button", { name: "급여 계산", exact: true }).click();
    const source = page.getByRole("region", {
      name: "소득세 산정 출처",
      exact: true,
    });
    await expect(source).toContainText("1,040 KRW");
    await expect(
      source.getByRole("link", { name: "공식 세액표 XLSX" }),
    ).toHaveAttribute("href", /2026\.03\.01\.xlsx$/);
    await page
      .getByRole("checkbox", {
        name: "지급일, 지급/공제액 및 법정 공제 여부를 확인했습니다.",
      })
      .check();
    await page.getByRole("button", { name: "급여 확정", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "급여명세서", exact: true }),
    ).toBeVisible();
    const response = await employee.request.get("/api/payroll", {
      params: { mode: "self", month },
    });
    expect(response.ok(), await response.text()).toBeTruthy();
    const own = (await response.json()) as PayrollView;
    expect(own).toMatchObject({
      mode: "self",
      statement: { deductions: "1040", status: "finalized" },
    });
    expect(JSON.stringify(own)).not.toMatch(
      /familyCount|eligibleChildren|withholdingEvidence|sourceSha256/,
    );
  } finally {
    await employeeContext.close();
  }
});
