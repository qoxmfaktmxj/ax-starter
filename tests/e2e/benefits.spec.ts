import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";
import { openWorkspacePage } from "./workspace-navigation";

test("좁은 화면에서 신청을 회수하고 다시 신청한 건을 조직 관리자가 승인한다", async ({
  page,
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 360, height: 740 },
  });
  const employee = await context.newPage();
  const code = "E2E-" + randomUUID().slice(0, 8).toUpperCase();
  try {
    await signInWithPassword(page, "org-manager");
    await expect(page).toHaveURL("/");
    await openWorkspacePage(page, "복리후생");
    await page.getByRole("button", { name: "지원 기준", exact: true }).click();
    const policy = page.getByRole("region", { name: "지원 기준 등록" });
    await policy.getByLabel("지원 코드").fill(code);
    await policy.getByLabel("지원항목 이름").fill(code);
    await policy.getByLabel("지원 한도").fill("30000");
    await policy.getByLabel("종료일").fill("2099-12-31");
    await policy.getByRole("button", { name: "저장", exact: true }).click();
    await expect(page.getByText("지원 기준을 저장했습니다.")).toBeVisible();

    await signInWithPassword(employee, "purchase-user");
    await expect(employee).toHaveURL("/");
    await openWorkspacePage(employee, "복리후생");
    const apply = employee.getByRole("region", { name: "복리후생 신청" });
    async function submit(reason: string) {
      await apply
        .getByRole("combobox", { name: "지원항목", exact: true })
        .selectOption({ label: code + " (" + code + ")" });
      await apply.getByLabel("신청 금액").fill("25000");
      await apply.getByLabel("신청 사유").fill(reason);
      await apply.getByRole("button", { name: "신청", exact: true }).click();
      await expect(employee.getByText("신청을 접수했습니다.")).toBeVisible();
    }
    await submit("회수하기 전 신청");
    await expect(
      employee.getByRole("button", { name: "복리후생 신청 처리", exact: true }),
    ).toHaveCount(0);

    const history = employee.getByRole("region", { name: "내 신청 이력" });
    await history.getByRole("button", { name: new RegExp(code) }).click();
    const selfDetail = employee.getByRole("region", { name: "신청 상세" });
    await selfDetail.getByRole("button", { name: "신청 회수" }).click();
    await expect(employee.getByText("신청을 회수했습니다.")).toBeVisible();
    await expect(
      selfDetail.getByText("회수 일시", { exact: true }),
    ).toBeVisible();
    await expect(
      selfDetail.getByText("회수하기 전 신청", { exact: true }),
    ).toBeVisible();

    await page
      .getByRole("button", { name: "복리후생 신청 처리", exact: true })
      .click();
    await page.getByRole("button", { name: "새로고침", exact: true }).click();
    const inbox = page.getByRole("region", { name: "처리 대기" });
    await expect(inbox.getByText("처리할 신청이 없습니다.")).toBeVisible();
    await employee.getByRole("button", { name: "상세 닫기" }).click();
    await submit("합성 복리후생 신청");
    await page.getByRole("button", { name: "새로고침", exact: true }).click();
    await page
      .getByRole("region", { name: "처리 대기" })
      .getByRole("button", { name: new RegExp(code) })
      .click();
    const detail = page.getByRole("region", { name: "신청 상세" });
    await expect(detail.getByText("합성 복리후생 신청")).toBeVisible();
    await detail.getByLabel("승인 금액").fill("20000");
    await detail.getByRole("button", { name: "승인", exact: true }).click();
    await expect(page.getByText("신청을 처리했습니다.")).toBeVisible();

    await employee
      .getByRole("button", { name: "새로고침", exact: true })
      .click();
    await history
      .getByRole("button", { name: new RegExp(code + ".*승인") })
      .click();
    await expect(
      employee
        .getByRole("region", { name: "신청 상세" })
        .getByText("승인", { exact: true }),
    ).toBeVisible();
    await expect(
      selfDetail.getByRole("button", { name: "신청 회수" }),
    ).toHaveCount(0);
    expect(
      await employee.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(360);
  } finally {
    await context.close();
  }
});
