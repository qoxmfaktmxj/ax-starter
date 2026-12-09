import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";
import { openWorkspacePage } from "./workspace-navigation";

test("HR 배정 및 수료 근거를 360px 사원 계정에서 본인 이력으로 확인한다", async ({
  page,
  browser,
  baseURL,
}) => {
  const employeeContext = await browser.newContext({
    baseURL,
    viewport: { width: 360, height: 740 },
  });
  const employee = await employeeContext.newPage();
  const code = "REQ-" + randomUUID().slice(0, 8).toUpperCase();
  const name = "합성 필수교육 " + code;
  const evidence = "합성 수료 확인 " + code;
  try {
    await signInWithPassword(page, "hr-admin");
    await expect(page).toHaveURL("/");
    await openWorkspacePage(page, "교육");
    await page.getByRole("button", { name: "교육 과정 관리" }).click();
    const course = page.getByRole("region", { name: "교육 과정 등록" });
    await course.getByLabel("과정 코드").fill(code);
    await course.getByLabel("과정명").fill(name);
    await course.getByRole("button", { name: "저장", exact: true }).click();
    await expect(page.getByText("교육 과정을 저장했습니다.")).toBeVisible();
    await page.getByRole("button", { name: "필수교육", exact: true }).click();
    const assignment = page.getByRole("region", {
      name: "조직별 필수교육 배정",
    });
    await assignment
      .getByRole("combobox", { name: "교육 과정", exact: true })
      .selectOption({ label: code + " / " + name });
    await assignment
      .getByRole("combobox", { name: "대상 조직", exact: true })
      .selectOption({ label: "가상조직A" });
    const due = assignment.getByLabel("이수 기한");
    const today = await due.getAttribute("min");
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await due.fill(today!);
    await assignment.getByRole("button", { name: "대상자 배정" }).click();
    await expect(page.getByText("필수교육을 배정했습니다.")).toBeVisible();

    await signInWithPassword(employee, "purchase-user");
    await expect(employee).toHaveURL("/");
    await openWorkspacePage(employee, "교육");
    await employee
      .getByRole("button", { name: "필수교육", exact: true })
      .click();
    const mine = employee.getByRole("region", { name: "내 필수교육" });
    const courseLabel = name + " / 가상조직A / " + today;
    await mine
      .getByRole("combobox", { name: "배정한 교육" })
      .selectOption({ label: courseLabel });
    await expect(mine.getByRole("listitem")).toHaveCount(1);
    await expect(mine.getByText("E007 / 가상사원07")).toBeVisible();
    await expect(mine.getByText("미이수", { exact: true })).toBeVisible();
    await expect(
      employee.getByRole("region", { name: "조직별 필수교육 배정" }),
    ).toHaveCount(0);
    await expect(mine.getByRole("button", { name: /이수 기록/ })).toHaveCount(
      0,
    );

    const status = page.getByRole("region", { name: "필수교육 이수 현황" });
    await status.getByRole("button", { name: "이수 기록 / E007" }).click();
    await status.getByLabel("수료 근거").fill(evidence);
    await status.getByRole("button", { name: "이수 확인" }).click();
    await expect(page.getByText("이수를 기록했습니다.")).toBeVisible();
    await expect(
      status.getByRole("button", { name: "이수 기록 / E007" }),
    ).toHaveCount(0);

    await employee.reload();
    await employee
      .getByRole("button", { name: "필수교육", exact: true })
      .click();
    await mine
      .getByRole("combobox", { name: "배정한 교육" })
      .selectOption({ label: courseLabel });
    await expect(
      mine.getByText("수료 근거 / " + evidence, { exact: true }),
    ).toBeVisible();
    await expect(mine.getByRole("listitem")).toHaveCount(1);
    expect(
      await employee.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(360);
  } finally {
    await employeeContext.close();
  }
});
