import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { Pool } from "pg";
import type { PayrollView } from "../../packages/contracts/payroll";
import type { PayrollProfileOverview } from "../../packages/contracts/payroll-profiles";
import type { WorkSheet } from "../../packages/contracts/day-work";
import { signInWithPassword } from "./login";

function isolatedDatabase() {
  const explicit = process.env.E2E_DATABASE_URL;
  const source = explicit ?? process.env.DATABASE_URL;
  if (!source || process.env.APP_PROFILE !== "test")
    throw new Error("급여 기준 검사는 test 프로필의 ax_e2e DB가 필요합니다.");
  const url = new URL(source);
  if (
    !explicit &&
    url.hostname === "test-db" &&
    url.pathname === "/ax_integration"
  )
    url.pathname = "/ax_e2e";
  const allowed = explicit
    ? ["test-db", "127.0.0.1", "localhost", "[::1]"]
    : ["test-db"];
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !allowed.includes(url.hostname) ||
    url.pathname !== "/ax_e2e" ||
    url.search ||
    url.hash
  )
    throw new Error("급여 기준 검사는 허용된 격리 ax_e2e DB를 사용하세요.");
  return new Pool({
    connectionString: url.href,
    max: 1,
    statement_timeout: 5000,
  });
}

test("효력일 기본급 예약과 월중 재계산을 확정하고 직원의 공개 명세를 확인한다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const db = isolatedDatabase();
  const employeeId = randomUUID();
  const employeeNo = "PP-" + employeeId.slice(0, 9);
  const month = "2025-11";
  const workedOn = "2025-11-03";
  const secondHalf = "2025-11-16";
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  const employee = await context.newPage();
  let previousEmployeeId: string | null = null;
  async function post<T>(target: Page, url: string, body: object): Promise<T> {
    const response = await target.request.post(url, {
      headers: { Origin: baseURL! },
      data:
        url === "/api/attendance/work"
          ? body
          : { requestId: randomUUID(), ...body },
    });
    expect(response.ok(), await response.text()).toBe(true);
    return response.json();
  }
  const profileView = page.getByRole("region", {
    name: "기준일 적용 급여",
    exact: true,
  });
  async function openProfiles(asOf: string) {
    await page.goto("/pay-profiles");
    await page.getByLabel("사번 또는 이름", { exact: true }).fill(employeeNo);
    await page.getByLabel("기준일", { exact: true }).fill(asOf);
    await page
      .getByRole("button", { name: "급여 기준 조회", exact: true })
      .click();
    await page
      .getByRole("combobox", { name: "대상 사원", exact: true })
      .selectOption(employeeId);
    await expect(profileView).toContainText(employeeNo);
  }
  async function save(effectiveFrom: string, amount: string, doc: string) {
    const form = page.getByRole("region", {
      name: "급여 기준 등록",
      exact: true,
    });
    await form.getByLabel("기본급 효력일", { exact: true }).fill(effectiveFrom);
    await form.getByLabel("월 기본급(원)", { exact: true }).fill(amount);
    await form.getByLabel("변경 근거", { exact: true }).fill(doc);
    await form
      .getByLabel("변경 사유", { exact: true })
      .fill("가상 사원 기본급 확인");
    await form
      .getByRole("button", { name: "급여 기준 저장", exact: true })
      .click();
    await expect(
      page.getByRole("status").filter({ hasText: "급여 기준을 저장했습니다." }),
    ).toBeVisible();
  }
  async function openPayroll() {
    await page.goto("/payroll");
    await page.getByRole("button", { name: "급여 처리", exact: true }).click();
    const criteria = page.getByRole("form", { name: "급여 조회 조건" });
    await criteria.getByLabel("귀속월", { exact: true }).fill(month);
    await criteria.getByLabel("사번", { exact: true }).fill(employeeNo);
    await criteria.getByRole("button", { name: "조회", exact: true }).click();
  }
  try {
    const {
      rows: [binding],
    } = await db.query<{
      id: string;
      employee_id: string | null;
      org_id: string;
    }>(
      "select id, employee_id, org_id from app_users where issuer='local-password' and subject='purchase-user'",
    );
    expect(binding).toBeDefined();
    previousEmployeeId = binding.employee_id;
    await db.query(
      "insert into employees (id,org_id,employee_no,name,hire_date) values ($1,$2,$3,$4,$5)",
      [
        employeeId,
        binding.org_id,
        employeeNo,
        "가상 효력일 급여 사원",
        "2025-01-01",
      ],
    );
    await db.query("update app_users set employee_id=$1 where id=$2", [
      employeeId,
      binding.id,
    ]);
    const {
      rows: [calendar],
    } = await db.query<{ future: string }>(
      "select (((clock_timestamp() at time zone 'Asia/Seoul')::date + 32))::text as future",
    );
    await signInWithPassword(page, "hr-admin");
    await expect(page).toHaveURL("/");
    await signInWithPassword(employee, "purchase-user");
    await expect(employee).toHaveURL("/");
    await post(page, "/api/attendance/work", {
      type: "assign",
      id: randomUUID(),
      employeeNo,
      plan: {
        from: workedOn,
        to: workedOn,
        weekdays: [1],
        daysOff: [],
        start: "09:00",
        end: "17:00",
        breakStart: null,
        breakEnd: null,
      },
    });
    const correction = randomUUID();
    await post(employee, "/api/attendance/work", {
      type: "request",
      id: correction,
      day: workedOn,
      reason: "가상 월 마감 타각",
      entries: [
        { kind: "IN", time: "09:00" },
        { kind: "OUT", time: "17:00" },
      ],
    });
    await post(page, "/api/attendance/work", {
      type: "decide",
      id: correction,
      employeeNo,
      approve: true,
    });
    const work: WorkSheet = await (
      await page.request.get("/api/attendance/work", {
        params: { employeeNo, date: workedOn },
      })
    ).json();
    await post(page, "/api/attendance/work", {
      type: "close",
      employeeNo,
      month,
      version: work.version,
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await openProfiles("2025-11-15");
    await save("2025-11-01", "3000000", "가상 첫 기본급 원천");
    await expect(profileView).toContainText("3,000,000");
    await page.goto("/pay-profiles?employeeId=" + employeeId);
    await expect(profileView).toContainText(employeeNo);
    await save(calendar.future, "3700000", "가상 미래 예약 원천");
    const before: PayrollProfileOverview = await (
      await page.request.get("/api/payroll-profiles", {
        params: { employeeId, asOf: calendar.future },
      })
    ).json();
    const reserved = before.history.find(
      (row) => row.effectiveFrom === calendar.future,
    );
    expect(reserved?.canCancel).toBe(true);
    const cancellation = page.getByRole("region", {
      name: "급여 기준 예약 취소",
      exact: true,
    });
    await cancellation
      .getByRole("combobox", { name: "취소할 급여 예약", exact: true })
      .selectOption(reserved!.id);
    await cancellation
      .getByLabel("예약 취소 사유", { exact: true })
      .fill("가상 예약 변경");
    await cancellation
      .getByRole("button", { name: "급여 예약 취소", exact: true })
      .click();
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "급여 기준 예약을 취소했습니다." }),
    ).toBeVisible();

    await openPayroll();
    let calculation = page.getByRole("region", {
      name: "급여 계산",
      exact: true,
    });
    await calculation.getByLabel("지급일", { exact: true }).fill("2025-12-05");
    await calculation
      .getByLabel("법정 공제 검증 근거", { exact: true })
      .fill("가상 공제 검토 QA-P1");
    await calculation
      .getByRole("button", { name: "급여 계산", exact: true })
      .click();
    await expect(
      page.getByRole("region", {
        name: "저장한 기본급 산정 근거",
        exact: true,
      }),
    ).toContainText("3,000,000");

    await openProfiles("2025-11-16");
    await save(secondHalf, "3600000", "가상 월중 변경 원천");
    await expect(profileView).toContainText("3,600,000");
    await openPayroll();
    calculation = page.getByRole("region", { name: "급여 계산", exact: true });
    const basis = calculation.getByRole("region", {
      name: "적용월 기본급 기준",
      exact: true,
    });
    await expect(basis).toContainText("2025-11-01 ~ 2025-11-15");
    await expect(basis).toContainText("2025-11-16 ~ 2025-11-30");
    await expect(basis).toContainText("3,300,000");
    const confirmation = page.getByRole("region", {
      name: "급여 확정",
      exact: true,
    });
    await expect(
      confirmation.getByRole("button", { name: "급여 확정", exact: true }),
    ).toBeDisabled();
    await calculation
      .getByRole("button", { name: "안분 후보 금액 적용", exact: true })
      .click();
    const reference = "가상 월중 일할 검토 QA-P2";
    await calculation
      .getByLabel("월중 안분 검토 근거", { exact: true })
      .fill(reference);
    await calculation
      .getByRole("button", { name: "급여 계산", exact: true })
      .click();
    await expect(
      page.getByRole("region", {
        name: "저장한 기본급 산정 근거",
        exact: true,
      }),
    ).toContainText(reference);
    await confirmation
      .getByRole("checkbox", {
        name: "지급일, 지급/공제액 및 법정 공제 여부를 확인했습니다.",
        exact: true,
      })
      .check();
    await confirmation
      .getByRole("button", { name: "급여 확정", exact: true })
      .click();
    await expect(confirmation).toHaveCount(0);
    await expect(
      page.getByRole("region", {
        name: "저장한 기본급 산정 근거",
        exact: true,
      }),
    ).toContainText("3,300,000");

    expect(
      (
        await employee.request.get("/api/payroll-profiles", {
          params: { employeeId },
        })
      ).status(),
    ).toBe(403);
    expect(
      (
        await employee.request.get("/api/payroll", {
          params: { mode: "manage", month, employeeNo },
        })
      ).status(),
    ).toBe(403);
    await employee.goto("/payroll");
    const ownCriteria = employee.getByRole("form", { name: "급여 조회 조건" });
    await ownCriteria.getByLabel("귀속월", { exact: true }).fill(month);
    await ownCriteria
      .getByRole("button", { name: "조회", exact: true })
      .click();
    await expect(
      employee.getByRole("region", { name: "급여명세서", exact: true }),
    ).toContainText("3,300,000");
    await expect(employee.getByText(reference, { exact: true })).toHaveCount(0);
    const own: PayrollView = await (
      await employee.request.get("/api/payroll", {
        params: { mode: "self", month },
      })
    ).json();
    expect(own).toMatchObject({
      mode: "self",
      statement: { status: "finalized", gross: "3300000" },
    });
    expect(JSON.stringify(own)).not.toContain(reference);
  } finally {
    try {
      await context.close();
      await db.query(
        "update app_users set employee_id = $2 where employee_id = $1 and issuer='local-password' and subject='purchase-user'",
        [employeeId, previousEmployeeId],
      );
      await db.query(
        "delete from finance_ledger_entries where journal_id in (select id from payroll_runs where employee_id=$1)",
        [employeeId],
      );
      await db.query(
        "delete from finance_journals where id in (select id from payroll_runs where employee_id=$1)",
        [employeeId],
      );
      for (const table of [
        "payroll_runs",
        "payroll_profiles",
        "day_work_closures",
        "attendance_punches",
        "punch_corrections",
        "day_work_plans",
      ])
        await db.query(`delete from ${table} where employee_id=$1`, [
          employeeId,
        ]);
      await db.query("delete from employees where id=$1", [employeeId]);
    } finally {
      await db.end();
    }
  }
});
