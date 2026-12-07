import {
  openWorkspacePage,
  openSettings,
  closeSettings,
} from "./workspace-navigation";
import { randomUUID } from "node:crypto";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { signInWithPassword } from "./login";

test("세 계정으로 교육 신청 상신, 조직 책임자 승인, 교육 담당자 최종 승인을 완료한다", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120000);
  const sessions: BrowserContext[] = [];
  async function account(name: string) {
    const c = await browser.newContext({
      baseURL,
      reducedMotion: "reduce",
      viewport: { width: 320, height: 740 },
    });
    sessions.push(c);
    const p = await c.newPage();
    await signInWithPassword(p, name);
    await expect(p).toHaveURL("/");
    return p;
  }
  const findReceipt = (p: Page, receipt: string) =>
    p
      .getByRole("region", { name: "결재 목록" })
      .getByRole("button", { name: new RegExp(receipt) });
  try {
    const applicant = await account("hr-admin"),
      manager = await account("org-manager"),
      reviewer = await account("education-reviewer");
    await reviewer.getByRole("radio", { name: "내 업무", exact: true }).check();
    await expect(
      reviewer.getByRole("link", { name: "처리할 건 열기" }),
    ).toBeVisible();
    await openWorkspacePage(applicant, "내 신청함");
    await applicant
      .getByRole("button", { name: "새 신청", exact: true })
      .click();
    await applicant.getByRole("button", { name: "과정 찾기" }).click();
    const picker = applicant.getByRole("dialog", { name: "교육 과정 찾기" });
    await picker.getByRole("radio", { name: /ED-002/ }).check();
    await picker.getByRole("button", { name: "선택 적용" }).click();
    const reason =
      "월별 교육 실적을 분석하는 데 필요한 통계 실습을 신청합니다.";
    await applicant.getByRole("textbox", { name: /신청 사유/ }).fill(reason);
    await applicant.getByRole("button", { name: "검토하기" }).click();
    await expect(
      applicant.getByRole("region", { name: "상신 결재선" }),
    ).toContainText("교육 담당자");
    await applicant.getByRole("button", { name: "상신하기" }).click();
    const detail = applicant.getByRole("region", { name: "접수 상세" });
    await expect(detail).toContainText("조직 책임자 결재 대기");
    const receipt = (await detail.getByText(/^AX-\d+$/).innerText()).trim();
    const id = new URL(applicant.url()).searchParams.get("id");
    expect((await reviewer.request.get("/api/approvals/" + id)).status()).toBe(
      404,
    );
    await reviewer.reload();
    await reviewer.getByRole("radio", { name: "내 업무", exact: true }).check();
    await expect(
      reviewer.getByRole("link", { name: new RegExp(receipt) }),
    ).toHaveCount(0);
    await openWorkspacePage(reviewer, "내 결재함");
    await expect(findReceipt(reviewer, receipt)).toHaveCount(0);
    await manager.goto("/");
    await manager.getByRole("radio", { name: "내 업무", exact: true }).check();
    await manager.getByRole("link", { name: new RegExp(receipt) }).click();
    await expect(
      manager.getByRole("region", { name: "접수 상세" }),
    ).toContainText(reason);
    await manager.getByRole("button", { name: "승인", exact: true }).click();
    await expect(
      manager.getByRole("region", { name: "접수 상세" }),
    ).toContainText("교육 담당자 결재 대기");
    await reviewer.reload();
    await findReceipt(reviewer, receipt).click();
    await reviewer.getByRole("button", { name: "반려", exact: true }).click();
    await expect(reviewer.getByLabel(/반려 사유/)).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await expect(
      reviewer.getByRole("region", { name: "접수 상세" }).getByRole("alert"),
    ).toHaveText("반려 사유를 입력하세요.");
    await reviewer
      .getByRole("button", { name: "목록으로", exact: true })
      .click();
    await expect(findReceipt(reviewer, receipt)).toBeFocused();
    await findReceipt(reviewer, receipt).press("Enter");

    await expect(
      reviewer.getByRole("button", { name: "승인", exact: true }),
    ).toBeVisible();
    await reviewer.screenshot({
      path: test.info().outputPath("approval-mobile.png"),
      fullPage: true,
    });
    await reviewer.setViewportSize({ width: 1440, height: 900 });
    await reviewer.screenshot({
      path: test.info().outputPath("approval-desktop.png"),
      fullPage: true,
    });

    for (const brand of ["이수 그린", "이수 블루"]) {
      for (const mode of ["라이트", "다크"]) {
        await openSettings(reviewer);
        const settings = reviewer.getByRole("dialog", { name: "화면 설정" });
        await settings.getByRole("radio", { name: brand, exact: true }).check();
        await settings.getByRole("radio", { name: mode, exact: true }).check();
        await closeSettings(reviewer);
        await expect(
          reviewer.getByRole("region", { name: "접수 상세" }),
        ).toContainText(receipt);
        expect(
          await reviewer.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
        ).toBe(true);
      }
    }
    await reviewer.getByRole("button", { name: "승인", exact: true }).click();
    await expect(
      reviewer
        .getByRole("region", { name: "접수 상세" })
        .getByText("승인 완료", { exact: true }),
    ).toBeVisible();
    await applicant.reload();
    await expect(detail.getByText("승인 완료", { exact: true })).toBeVisible();
    await expect(detail).toContainText(receipt);
    const dto = await (
      await applicant.request.get("/api/approvals/" + id)
    ).json();
    expect(dto.rowVersion).toBe(3);
    expect(dto.steps.map((s: { status: string }) => s.status)).toEqual([
      "APPROVED",
      "APPROVED",
    ]);
    expect(
      await applicant.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  } finally {
    await Promise.all(sessions.map((c) => c.close()));
  }
});

test("승인 응답 유실 후 같은 결정 재시도, 최종 반려, 복사 재상신과 회수", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120000);
  const contexts: BrowserContext[] = [];
  async function login(name: string) {
    const c = await browser.newContext({ baseURL, reducedMotion: "reduce" });
    contexts.push(c);
    const p = await c.newPage();
    await signInWithPassword(p, name);
    await expect(p).toHaveURL("/");
    return p;
  }
  try {
    const applicant = await login("hr-admin"),
      manager = await login("org-manager"),
      final = await login("education-reviewer");
    const origin = { origin: baseURL! };
    const draft = await applicant.request.post("/api/requests", {
      headers: origin,
      data: { requestId: randomUUID(), courseId: "1", reason: "재신청 테스트" },
    });
    expect(draft.ok()).toBe(true);
    const { id, rowVersion } = await draft.json();
    const review = await (
      await applicant.request.get("/api/requests/" + id + "/review")
    ).json();
    const receipt = await applicant.request.post(
      "/api/requests/" + id + "/submit",
      {
        headers: origin,
        data: {
          requestId: randomUUID(),
          rowVersion,
          reviewToken: review.reviewToken,
        },
      },
    );
    expect(receipt.ok()).toBe(true);
    const doc = await receipt.json();
    await manager.goto("/approvals?id=" + doc.id);
    const keys: string[] = [];
    await manager.route("**/api/approvals/*/decision", async (r) => {
      keys.push(r.request().postDataJSON().requestId);
      if (keys.length === 1) {
        const response = await r.fetch();
        expect(response.ok()).toBe(true);
        await r.abort("failed");
      } else await r.continue();
    });
    await manager.getByRole("button", { name: "승인", exact: true }).click();
    await expect(manager.getByText(/결과를 확인하지 못했습니다/)).toBeVisible();
    await manager.getByRole("button", { name: "승인", exact: true }).click();
    await expect(
      manager.getByRole("region", { name: "접수 상세" }),
    ).toContainText("교육 담당자 결재 대기");
    expect(keys[0]).toBe(keys[1]);
    await final.goto("/approvals?id=" + doc.id);
    await final
      .getByRole("textbox", { name: /반려 사유/ })
      .fill("일정 확인 후 다시 신청하세요.");
    await final.getByRole("button", { name: "반려", exact: true }).click();
    await expect(
      final.getByRole("region", { name: "접수 상세" }),
    ).toContainText("일정 확인 후 다시 신청하세요.");
    await applicant.goto("/approvals?box=mine&id=" + doc.id);
    await applicant.getByRole("button", { name: "복사해 새로 작성" }).click();
    await expect(
      applicant.getByRole("textbox", { name: /신청 사유/ }),
    ).toHaveValue("재신청 테스트");
    await applicant.getByRole("button", { name: "검토하기" }).click();
    await applicant.getByRole("button", { name: "상신하기" }).click();
    await expect(
      applicant.getByRole("region", { name: "접수 상세" }),
    ).toContainText("조직 책임자 결재 대기");
    expect(new URL(applicant.url()).searchParams.get("id")).not.toBe(doc.id);
    await applicant.getByRole("button", { name: "신청 회수" }).click();
    await expect(
      applicant
        .getByRole("region", { name: "접수 상세" })
        .getByText("회수", { exact: true }),
    ).toBeVisible();
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});
