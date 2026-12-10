import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { Pool } from "pg";
import type { LeaveAccrualWorkspace } from "../../packages/contracts/leave-accrual-workspace";
import type { LeaveOverview } from "../../packages/contracts/leave";
import { signInWithPassword } from "./login";

function isolatedDatabase() {
  const explicit = process.env.E2E_DATABASE_URL;
  const source = explicit ?? process.env.DATABASE_URL;
  if (!source || process.env.APP_PROFILE !== "test")
    throw new Error("연차 발생 검사는 test 프로필의 ax_e2e DB가 필요합니다.");
  const url = new URL(source);
  if (
    !explicit &&
    url.hostname === "test-db" &&
    url.pathname === "/ax_integration"
  )
    url.pathname = "/ax_e2e";
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !(explicit
      ? ["test-db", "127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      : url.hostname === "test-db") ||
    url.pathname !== "/ax_e2e" ||
    url.search ||
    url.hash
  )
    throw new Error(
      "연차 발생 검사의 DB는 허용된 격리 경로 E2E_DATABASE_URL로 지정하세요.",
    );
  return new Pool({
    connectionString: url.href,
    max: 1,
    statement_timeout: 5000,
  });
}

async function restore(
  pool: Pool,
  employeeId: string,
  originalId: string | null,
  code: string,
) {
  await pool.query(
    "update app_users set employee_id=$2 where employee_id=$1 and issuer='local-password' and subject='purchase-user'",
    [employeeId, originalId],
  );
  const conn = await pool.connect();
  try {
    await conn.query("begin");
    await conn.query(
      "delete from leave_statutory_allocations using leave_statutory_entitlements where entitlement_id=leave_statutory_entitlements.id and employee_id=$1",
      [employeeId],
    );
    await conn.query(
      "delete from leave_statutory_manual_matches using leave_statutory_entitlements where entitlement_id=leave_statutory_entitlements.id and employee_id=$1",
      [employeeId],
    );
    for (const table of [
      "leave_statutory_entitlements",
      "leave_accrual_reviews",
      "leave_requests",
      "leave_grants",
      "day_work_plans",
    ]) {
      await conn.query(`delete from ${table} where employee_id=$1`, [
        employeeId,
      ]);
    }
    await conn.query("delete from leave_policies where code=$1", [code]);
    await conn.query("delete from employees where id=$1", [employeeId]);
    await conn.query("commit");
  } catch (error) {
    await conn.query("rollback");
    throw error;
  } finally {
    conn.release();
  }
}

test("관리자가 법정 연차를 반영하고 사원은 모바일에서 본인 예약과 사용을 확인한다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const pool = isolatedDatabase();
  const employeeId = randomUUID();
  const employeeNo = "LEAVE-" + employeeId.slice(0, 8);
  const code = "QA-ANNUAL-" + employeeId.slice(0, 8).toUpperCase();
  const actorContext = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  const actor = await actorContext.newPage();
  let originalId: string | null = null;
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
  try {
    const original = await pool.query<{
      id: string;
      employee_id: string | null;
      org_id: string;
    }>(
      "select id, employee_id, org_id from app_users where issuer='local-password' and subject='purchase-user'",
    );
    expect(original.rowCount).toBe(1);
    const binding = original.rows[0];
    originalId = binding.employee_id;
    const dateResult = await pool.query<{ today: string }>(
      "select ((clock_timestamp() at time zone 'Asia/Seoul')::date)::text as today",
    );
    const { today } = dateResult.rows[0];
    const [year, month] = today.split("-").map(Number);
    const hireDate = new Date(Date.UTC(year, month - 2, 1))
      .toISOString()
      .slice(0, 10);
    const accrualDate = today.slice(0, 7) + "-01";
    await pool.query(
      "insert into employees (id,org_id,employee_no,name,hire_date) values ($1,$2,$3,$4,$5)",
      [employeeId, binding.org_id, employeeNo, "가상 연차 확인 사원", hireDate],
    );
    await pool.query("update app_users set employee_id=$1 where id=$2", [
      employeeId,
      binding.id,
    ]);

    await signInWithPassword(page, "hr-admin");
    await expect(page).toHaveURL("/");
    await signInWithPassword(actor, "purchase-user");
    await expect(actor).toHaveURL("/");
    const policy = await post<{ id: string }>(page, "/api/leave", {
      action: "createPolicy",
      year,
      code,
      name: "가상 법정 연차",
      unit: 30,
    });
    await post(page, "/api/leave", {
      action: "grant",
      policyId: policy.id,
      employeeId,
      minutes: 120,
    });
    await post(page, "/api/attendance/work", {
      type: "assign",
      id: randomUUID(),
      employeeNo,
      plan: {
        from: today,
        to: today,
        weekdays: [new Date(today + "T00:00:00Z").getUTCDay() || 7],
        daysOff: [],
        start: "09:00",
        end: "18:00",
        breakStart: "12:00",
        breakEnd: "13:00",
      },
    });

    await page.goto("/leave-accrual");
    await page
      .getByRole("button", { name: "사원 연차 발생", exact: true })
      .click();
    await page.getByLabel("사번 또는 이름", { exact: true }).fill(employeeNo);
    await page.getByRole("button", { name: "사원 검색", exact: true }).click();
    await page
      .getByRole("combobox", { name: "대상 사원", exact: true })
      .selectOption(employeeNo);
    await page
      .getByRole("combobox", { name: "부여 기준", exact: true })
      .selectOption(policy.id);
    await page
      .getByRole("button", { name: "발생 미리보기", exact: true })
      .click();
    const preview = page.getByRole("region", {
      name: "연차 발생 미리보기",
      exact: true,
    });
    await expect(preview.getByText(/증빙 확인 필요/)).toBeVisible();
    await expect(
      page.getByRole("button", { name: "연차 원장에 반영", exact: true }),
    ).toHaveCount(0);
    const review = page.getByRole("region", {
      name: "연차 발생 검토",
      exact: true,
    });
    await review
      .getByRole("combobox", { name: "연차 적용 여부", exact: true })
      .selectOption("APPLICABLE");
    await review
      .getByLabel("재직 및 적용 증빙", { exact: true })
      .fill("가상 재직 확인 QA-202");
    await review
      .getByRole("combobox", { name: "근로시간 구분", exact: true })
      .selectOption("FULL_TIME");
    await review
      .getByLabel("1일 소정근로시간(분)", { exact: true })
      .fill("480");
    await review
      .getByRole("checkbox", { name: "확인한 출근 증빙 입력", exact: true })
      .check();
    await review
      .getByLabel("출근 증빙 출처", { exact: true })
      .fill("가상 단체 출근 원장 QA-203");
    await review.getByLabel("소정근로일", { exact: true }).fill("20");
    await review.getByLabel("출근일", { exact: true }).fill("20");
    await review
      .getByRole("combobox", { name: "기존 부여분 확인", exact: true })
      .selectOption("MATCHED");
    await review
      .getByRole("spinbutton", { name: /^대사 시간\(분\)/ })
      .fill("120");
    const managerMemo = "가상 기존 부여 대사 QA-204";
    await review.getByLabel("검토 메모", { exact: true }).fill(managerMemo);
    await review
      .getByRole("button", { name: "검토 저장 및 재계산", exact: true })
      .click();
    await expect(
      page.getByRole("region", { name: "저장한 검토 근거" }),
    ).toContainText(managerMemo);
    await expect(preview.getByText(/발생 대상/)).toBeVisible();
    await expect(
      page.getByRole("region", { name: "연차 발생 적용", exact: true }),
    ).toContainText("기존 미사용 이전(분) 120");
    await page
      .getByRole("button", { name: "연차 원장에 반영", exact: true })
      .click();
    await page
      .getByRole("button", { name: "원장 반영 확정", exact: true })
      .click();
    await expect(
      page.getByRole("status").filter({ hasText: "연차 원장에 반영했습니다." }),
    ).toBeVisible();

    const denial = await actor.request.get(
      "/api/leave/accrual?view=manage&employeeId=" + employeeId,
    );
    expect(denial.status()).toBe(403);
    const deniedApply = await actor.request.post("/api/leave/accrual/apply", {
      headers: { Origin: baseURL! },
      data: {
        requestId: randomUUID(),
        reviewId: randomUUID(),
        version: "0".repeat(64),
      },
    });
    expect(deniedApply.status()).toBe(403);
    const own: LeaveAccrualWorkspace = await (
      await actor.request.get("/api/leave/accrual?view=self")
    ).json();
    expect(own.employee?.id).toBe(employeeId);
    expect(own.preview).toBeNull();
    expect(own.ledger).toMatchObject([
      {
        validFrom: accrualDate,
        minutes: 480,
        manualTransferredMinutes: 120,
        available: 480,
      },
    ]);
    expect(JSON.stringify(own)).not.toContain(managerMemo);
    const isolated: LeaveAccrualWorkspace = await (
      await actor.request.get(
        "/api/leave/accrual?view=self&employeeId=" + originalId,
      )
    ).json();
    expect(isolated.employee?.id).toBe(employeeId);
    await actor.goto("/leave-accrual");
    const balance = actor.getByRole("region", {
      name: "연차 발생 잔량",
      exact: true,
    });
    await expect(
      balance.getByText("가용 시간(분)", { exact: true }),
    ).toBeVisible();
    await expect(
      actor.getByRole("button", { name: "사원 연차 발생", exact: true }),
    ).toHaveCount(0);
    await actor
      .getByRole("button", { name: "휴가 신청으로", exact: true })
      .click();
    await expect(actor).toHaveURL("/leave");
    const form = actor.getByRole("region", { name: "휴가 신청", exact: true });
    await form
      .getByRole("combobox", { name: "휴가 기준", exact: true })
      .selectOption(policy.id);
    await form.getByLabel("휴가일", { exact: true }).fill(today);
    await form.getByLabel("시작 시각", { exact: true }).fill("13:00");
    await form.getByLabel("종료 시각", { exact: true }).fill("15:00");
    await form.getByLabel("신청 사유", { exact: true }).fill("가상 연차 사용");
    await form.getByRole("button", { name: "휴가 신청", exact: true }).click();
    await expect(
      actor
        .getByRole("status")
        .filter({ hasText: "휴가 정보를 저장했습니다." }),
    ).toBeVisible();
    const overview: LeaveOverview = await (
      await actor.request.get("/api/leave?view=self")
    ).json();
    const requested = overview.entries.find(
      (entry) => entry.policyId === policy.id,
    );
    expect(requested?.status).toBe("PENDING");
    await actor.goto("/leave-accrual");
    const usage = actor.getByRole("region", {
      name: "법정 연차 예약과 사용",
      exact: true,
    });
    await expect(
      usage.getByRole("gridcell", { name: "승인 대기 / 예약", exact: true }),
    ).toBeVisible();
    await post(page, "/api/leave", {
      action: "approve",
      leaveId: requested?.id,
      rowVersion: requested?.rowVersion,
    });
    await actor.getByRole("button", { name: "새로고침", exact: true }).click();
    await expect(
      usage.getByRole("gridcell", { name: "승인 / 사용", exact: true }),
    ).toBeVisible();
    const final: LeaveAccrualWorkspace = await (
      await actor.request.get("/api/leave/accrual?view=self")
    ).json();
    expect(final.ledger).toMatchObject([
      { minutes: 480, pending: 0, used: 120, available: 360 },
    ]);
  } finally {
    try {
      await actorContext.close();
      await restore(pool, employeeId, originalId, code);
    } finally {
      await pool.end();
    }
  }
});
