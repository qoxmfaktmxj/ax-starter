import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { Pool } from "pg";
import type { SeveranceWorkspace } from "../../packages/contracts/severance-workspace";
import { formatDecimal } from "../../packages/ui/formatDecimal";
import { signInWithPassword } from "./login";

function isolatedDatabase() {
  const explicit = process.env.E2E_DATABASE_URL;
  const source = explicit ?? process.env.DATABASE_URL;
  if (!source || process.env.APP_PROFILE !== "test")
    throw new Error("퇴직금 검사는 test 프로필의 ax_e2e DB가 필요합니다.");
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
    throw new Error("퇴직금 검사는 허용된 격리 ax_e2e DB를 사용하세요.");
  return new Pool({
    connectionString: url.href,
    max: 1,
    statement_timeout: 5000,
  });
}

test("퇴직금 근거의 누락을 확인하고 390px에서 산정과 확정을 처리한다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const db = isolatedDatabase();
  const employeeId = randomUUID();
  const caseId = randomUUID();
  const payrollId = randomUUID();
  const employeeNo = "SEV-" + employeeId.slice(0, 8);
  const retiredOn = "2025-03-14";
  const otherContext = await browser.newContext({ baseURL });
  const other = await otherContext.newPage();
  const annualEvidence = "가상 연차수당 없음 확인";
  try {
    const {
      rows: [admin],
    } = await db.query<{ id: string; org_id: string; name: string }>(
      "select app_users.id, app_users.org_id, organizations.name from app_users join organizations on organizations.id=app_users.org_id where issuer='local-password' and subject='hr-admin'",
    );
    expect(admin).toBeDefined();
    await db.query(
      "insert into employees(id,org_id,employee_no,name,hire_date,retired_on,status) values($1,$2,$3,$4,$5,$6,'RETIRED')",
      [
        employeeId,
        admin.org_id,
        employeeNo,
        "가상 퇴직금 사원",
        "2021-01-01",
        retiredOn,
      ],
    );
    await db.query(
      "insert into retirement_cases(id,employee_id,employee_no,employee_name,org_name,retirement_date,reason,status,items,created_by,confirmed_by,confirmed_at) values($1,$2,$3,$4,$5,$6,$7,'CONFIRMED','[]',$8,$8,now())",
      [
        caseId,
        employeeId,
        employeeNo,
        "가상 퇴직금 사원",
        admin.name,
        retiredOn,
        "가상 검사 데이터",
        admin.id,
      ],
    );
    await db.query(
      "insert into payroll_runs(id,org_id,employee_id,month,snapshot,finalized_at) values($1,$2,$3,'2025-01',$4::jsonb,now())",
      [
        payrollId,
        admin.org_id,
        employeeId,
        JSON.stringify({ gross: "3200000" }),
      ],
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await signInWithPassword(page, "hr-admin");
    await expect(page).toHaveURL("/");
    await page.goto("/retirement");
    await page
      .getByRole("combobox", { name: "퇴직 처리 건", exact: true })
      .selectOption(caseId);
    await page
      .getByRole("button", { name: "퇴직금 산정 열기", exact: true })
      .click();
    await expect(page).toHaveURL("/severance?caseId=" + caseId);
    await expect(
      page.getByRole("region", { name: "퇴직금 산정 기간" }),
    ).toContainText("2024-12-15 ~ 2025-03-14");
    await expect(
      page
        .getByRole("region", { name: "확정 급여 근거" })
        .getByRole("gridcell", { name: "3,200,000", exact: true }),
    ).toBeVisible();
    const form = page.getByRole("region", {
      name: "퇴직금 산정 근거",
      exact: true,
    });
    await form
      .getByRole("combobox", { name: "퇴직급여 제도", exact: true })
      .selectOption("STATUTORY");
    await form
      .getByLabel("계속근로 확인 근거", { exact: true })
      .fill("가상 인사대장 QA-SERV");
    await form.getByLabel("4주 소정근로시간(분)", { exact: true }).fill("9600");
    await form
      .getByRole("checkbox", {
        name: "계속근로 여부를 확인했습니다.",
        exact: true,
      })
      .check();
    await form
      .getByRole("checkbox", {
        name: "산정 기간의 약정 근로시간을 확인했습니다.",
        exact: true,
      })
      .check();
    async function wage(
      index: number,
      from: string,
      to: string,
      won: string,
      receipt: string,
      payroll = false,
    ) {
      const line = form.getByRole("group", {
        name: "임금 귀속행 " + index,
        exact: true,
      });
      if (payroll) {
        await line
          .getByRole("combobox", { name: "임금 원천", exact: true })
          .selectOption("PAYROLL");
        await line
          .getByRole("combobox", { name: "확정 급여 원천", exact: true })
          .selectOption(payrollId);
      }
      await line.getByLabel("귀속 시작일", { exact: true }).fill(from);
      await line.getByLabel("귀속 종료일", { exact: true }).fill(to);
      await line.getByLabel("금액(원)", { exact: true }).fill(won);
      await line.getByLabel("증빙 문서", { exact: true }).fill(receipt);
    }
    await wage(1, "2024-12-15", "2024-12-31", "1200000", "가상 급여 QA-12");
    await form
      .getByRole("button", { name: "퇴직금 산정", exact: true })
      .click();
    const result = page.getByRole("region", {
      name: "퇴직금 산정 결과",
      exact: true,
    });
    await expect(
      result.getByText(/직전 3개월의 정확한 임금 귀속 구간/),
    ).toBeVisible();
    await expect(
      result.getByRole("button", { name: "퇴직금 산정 확정" }),
    ).toHaveCount(0);
    await result
      .getByRole("button", { name: "근거 수정 및 재산정", exact: true })
      .click();
    await form
      .getByRole("button", { name: "계속근로 제외행 추가", exact: true })
      .click();
    const service = form.getByRole("group", {
      name: "계속근로 제외 근거 1",
      exact: true,
    });
    await service
      .getByRole("combobox", { name: "계속근로 제외 기준", exact: true })
      .selectOption("WORK_RULES");
    await service.getByLabel("제외 시작일", { exact: true }).fill("2023-05-01");
    await service.getByLabel("제외 종료일", { exact: true }).fill("2023-05-03");
    await service
      .getByLabel("증빙 문서", { exact: true })
      .fill("가상 약정 휴직 근거 QA-S1");
    await service
      .getByRole("checkbox", {
        name: "법정 보호기간과 겹치지 않음을 확인했습니다.",
        exact: true,
      })
      .check();
    for (const [index, from, to, won, receipt] of [
      [2, "2025-01-01", "2025-01-31", "3200000", "가상 급여 QA-01"],
      [3, "2025-02-01", "2025-02-28", "3000000", "가상 급여 QA-02"],
      [4, "2025-03-01", "2025-03-14", "1500000", "가상 급여 QA-03"],
    ] as const) {
      await form
        .getByRole("button", { name: "임금 귀속행 추가", exact: true })
        .click();
      await wage(index, from, to, won, receipt, index === 2);
    }
    await form
      .getByRole("button", { name: "제외행 추가", exact: true })
      .click();
    const exclusion = form.getByRole("group", {
      name: "평균임금 제외 근거 1",
      exact: true,
    });
    await exclusion
      .getByRole("combobox", { name: "제외 사유", exact: true })
      .selectOption("EMPLOYER_SHUTDOWN");
    await exclusion
      .getByLabel("귀속 시작일", { exact: true })
      .fill("2025-01-10");
    await exclusion
      .getByLabel("귀속 종료일", { exact: true })
      .fill("2025-01-11");
    await exclusion.getByLabel("금액(원)", { exact: true }).fill("200000");
    await exclusion
      .getByLabel("증빙 문서", { exact: true })
      .fill("가상 휴업 QA-01");
    await form.getByLabel("상여금(원)", { exact: true }).fill("0");
    await form
      .getByLabel("상여금 증빙", { exact: true })
      .fill("가상 상여금 없음 확인");
    await form
      .getByLabel("퇴직 전 지급사유가 확정된 연차수당(원)", { exact: true })
      .fill("0");
    await form
      .getByLabel("퇴직 전 지급사유가 확정된 연차수당 증빙", { exact: true })
      .fill(annualEvidence);
    await form.getByLabel("일 통상임금(원)", { exact: true }).fill("100000.25");
    await form
      .getByLabel("일 통상임금 증빙", { exact: true })
      .fill("가상 통상임금 QA-WAGE");
    await form
      .getByRole("button", { name: "퇴직금 산정", exact: true })
      .click();
    await expect(result.getByText(/산정 완료/)).toBeVisible();
    await result
      .getByRole("button", { name: "퇴직금 산정 확정", exact: true })
      .click();
    const finalize = result.getByRole("button", {
      name: "산정 확정 실행",
      exact: true,
    });
    await expect(finalize).toBeDisabled();
    await result
      .getByRole("checkbox", {
        name: "임금과 제외 기간, 적용 조건을 확인했습니다.",
        exact: true,
      })
      .check();
    await finalize.click();
    await expect(result.getByText(/확정 완료/)).toBeVisible();
    await page.goto("/severance?caseId=" + caseId);
    const dto: SeveranceWorkspace = await (
      await page.request.get("/api/severance?caseId=" + caseId)
    ).json();
    expect(dto.detail?.draft?.finalizedAt).toBeTruthy();
    expect(dto.detail?.draft?.result).toMatchObject({
      status: "CALCULATED",
      serviceExcludedDays: 3,
      excludedDays: 2,
      excludedWages: "200000",
    });
    await expect(
      result.getByText(formatDecimal(dto.detail!.draft!.result.grossWon), {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      result.getByRole("button", { name: "근거 수정 및 재산정" }),
    ).toHaveCount(0);

    await signInWithPassword(other, "purchase-user");
    await expect(other).toHaveURL("/");
    const denied = await other.request.get("/api/severance?caseId=" + caseId);
    expect(denied.status()).toBe(403);
    expect(await denied.text()).not.toContain(annualEvidence);
    await other.goto("/severance");
    await expect(
      other
        .getByRole("alert")
        .filter({ hasText: "이 업무에 접근할 권한이 없습니다." }),
    ).toBeVisible();
    await expect(
      other.getByRole("combobox", { name: "퇴직대상 사원" }),
    ).toHaveCount(0);
  } finally {
    try {
      await otherContext.close();
      await db.query("delete from severance_cases where case_id=$1", [caseId]);
      await db.query("delete from payroll_runs where id=$1", [payrollId]);
      await db.query("delete from retirement_cases where id=$1", [caseId]);
      await db.query("delete from employees where id=$1", [employeeId]);
    } finally {
      await db.end();
    }
  }
});

test("이름과 사번으로 검색하고 작성 중 입력을 지키며 다른 페이지의 퇴직 건을 연다", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const db = isolatedDatabase();
  const tag = randomUUID().slice(0, 6);
  const name = "가상 퇴직 탐색 " + tag;
  const fixtures = Array.from({ length: 27 }, (_, index) => ({
    caseId: randomUUID(),
    employeeId: randomUUID(),
    employeeNo: "SP-" + tag + "-" + String(index + 1).padStart(2, "0"),
    employeeName: name + " " + String(index + 1),
  }));
  try {
    const {
      rows: [admin],
    } = await db.query<{ id: string; org_id: string; name: string }>(
      "select app_users.id, app_users.org_id, organizations.name from app_users join organizations on organizations.id=app_users.org_id where issuer='local-password' and subject='hr-admin'",
    );
    expect(admin).toBeDefined();
    for (const fixture of fixtures) {
      await db.query(
        "insert into employees(id,org_id,employee_no,name,hire_date,retired_on,status) values($1,$2,$3,$4,'2021-01-01','2025-03-14','RETIRED')",
        [
          fixture.employeeId,
          admin.org_id,
          fixture.employeeNo,
          fixture.employeeName,
        ],
      );
      await db.query(
        "insert into retirement_cases(id,employee_id,employee_no,employee_name,org_name,retirement_date,reason,status,items,created_by,confirmed_by,confirmed_at) values($1,$2,$3,$4,$5,'2025-03-14','가상 탐색 검사','CONFIRMED','[]',$6,$6,now())",
        [
          fixture.caseId,
          fixture.employeeId,
          fixture.employeeNo,
          fixture.employeeName,
          admin.name,
          admin.id,
        ],
      );
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await signInWithPassword(page, "hr-admin");
    await expect(page).toHaveURL("/");
    const browse = await page.request.get("/api/severance", {
      params: { q: name, page: 2 },
    });
    expect(browse.ok()).toBe(true);
    const result: SeveranceWorkspace = await browse.json();
    expect(result).toMatchObject({ page: 2, total: 27, hasNext: false });
    expect(result.cases).toHaveLength(2);
    const linked = result.cases[0];
    const next = result.cases[1];
    await page.goto("/severance?caseId=" + linked.id);
    const detail = page.getByRole("region", {
      name: "퇴직금 산정 기간",
      exact: true,
    });
    await expect(detail).toContainText(linked.employeeNo);
    const search = page.getByLabel("퇴직 사번 또는 이름", { exact: true });
    await search.fill(name);
    await page
      .getByRole("button", { name: "퇴직대상 검색", exact: true })
      .click();
    await expect(
      page.getByRole("status").filter({ hasText: "퇴직대상 27건 / 1페이지" }),
    ).toBeVisible();
    const choices = page.getByRole("combobox", {
      name: "퇴직대상 사원",
      exact: true,
    });
    await expect(choices).toHaveValue(linked.id);
    const input = page.getByLabel("계속근로 확인 근거", { exact: true });
    await input.fill("가상 임시 입력 보존");
    const pager = page.getByRole("navigation", { name: "퇴직대상 페이지" });
    await pager.getByRole("button", { name: "다음", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog
      .getByRole("button", { name: "계속 편집", exact: true })
      .click();
    await expect(input).toHaveValue("가상 임시 입력 보존");
    await pager.getByRole("button", { name: "다음", exact: true }).click();
    await dialog
      .getByRole("button", { name: "버리고 이동", exact: true })
      .click();
    await expect(
      page.getByRole("status").filter({ hasText: "퇴직대상 27건 / 2페이지" }),
    ).toBeVisible();
    await expect(input).toHaveValue("");
    await choices.selectOption(next.id);
    await expect(detail).toContainText(next.employeeNo);

    await search.fill(next.employeeNo);
    await search.press("Enter");
    await expect(
      page.getByRole("status").filter({ hasText: "퇴직대상 1건 / 1페이지" }),
    ).toBeVisible();
    await expect(choices).toHaveValue(next.id);
    await expect(detail).toContainText(next.employeeNo);
  } finally {
    try {
      await db.query(
        "delete from retirement_cases where id = any($1::uuid[])",
        [fixtures.map((row) => row.caseId)],
      );
      await db.query("delete from employees where id = any($1::uuid[])", [
        fixtures.map((row) => row.employeeId),
      ]);
    } finally {
      await db.end();
    }
  }
});
