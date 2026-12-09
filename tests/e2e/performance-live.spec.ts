import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type { PerformanceWorkspace } from "../../packages/contracts/performance";
import { signInWithPassword } from "./login";

async function readWorkspace(page: Page): Promise<PerformanceWorkspace> {
  const response = await page.request.get("/api/performance");
  expect(response.ok(), await response.text()).toBeTruthy();
  return response.json();
}

function postReview(page: Page, data: object) {
  return page.request.post("/api/performance", {
    headers: { origin: new URL(page.url()).origin },
    data: { requestId: randomUUID(), ...data },
  });
}

test("실서버에서 배정된 평가자만 제출하고 HR 확정 뒤 평가 대상자가 결과를 확인한다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const evaluatorContext = await browser.newContext({ baseURL });
  const subjectContext = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  const evaluator = await evaluatorContext.newPage();
  const subject = await subjectContext.newPage();
  try {
    await signInWithPassword(page, "hr-admin");
    await signInWithPassword(evaluator, "org-manager");
    await signInWithPassword(subject, "purchase-user");
    await expect(page).toHaveURL("/");
    await expect(evaluator).toHaveURL("/");
    await expect(subject).toHaveURL("/");
    const { organizations, today } = await readWorkspace(page);
    const org = organizations.find((entry) => entry.name === "가상조직A");
    expect(org).toBeDefined();
    const title = "실서버 평가 " + randomUUID().slice(0, 8);
    const criteria = [
      {
        name: "업무 기록 확인",
        description: "업무 기록을 보고 1점부터 5점으로 평가",
      },
    ];
    const created = await postReview(page, {
      action: "saveCycle",
      id: null,
      rowVersion: null,
      orgId: org?.id,
      title,
      beginsOn: today,
      endsOn: today,
      criteria,
    });
    expect(created.ok(), await created.text()).toBeTruthy();
    const { id: cycleId } = (await created.json()) as { id: string };
    const assigned = await postReview(page, {
      action: "assign",
      cycleId,
      rowVersion: null,
      employeeNo: "E007",
      evaluatorNo: "E002",
    });
    expect(assigned.ok(), await assigned.text()).toBeTruthy();
    const { id } = (await assigned.json()) as { id: string };
    const forbidden = await postReview(subject, {
      action: "submit",
      id,
      rowVersion: 1,
      scores: [5],
      feedback: "본인 직접 제출 검사",
    });
    expect(forbidden.status()).toBe(404);
    const draft = await readWorkspace(subject);
    expect(draft.assignments.some((review) => review.id === id)).toBe(false);
    expect(draft.ownResults.some((review) => review.id === id)).toBe(false);
    expect(draft.reviews).toEqual([]);

    const feedback = "실서버 평가 의견 " + title;
    await evaluator.goto("/performance");
    await evaluator
      .getByRole("combobox", { name: "평가 대상", exact: true })
      .selectOption(id);
    await evaluator
      .getByRole("combobox", { name: /업무 기록 확인/ })
      .selectOption("4");
    await evaluator.getByLabel("평가 의견", { exact: true }).fill(feedback);
    await evaluator
      .getByRole("button", { name: "평가 제출", exact: true })
      .click();
    await expect(evaluator.getByText(feedback, { exact: true })).toBeVisible();
    expect(
      (await readWorkspace(subject)).ownResults.some(
        (review) => review.id === id,
      ),
    ).toBe(false);

    const noFinalize = await postReview(evaluator, {
      action: "finalize",
      id,
      rowVersion: 2,
    });
    expect(noFinalize.status()).toBe(403);
    await page.goto("/performance");
    await page
      .getByRole("combobox", { name: "평가 기간", exact: true })
      .selectOption(cycleId);
    await page.getByText(/E007.*제출 완료/).click();
    await expect(page.getByText(feedback, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "평가 확정", exact: true }).click();
    await expect(page.getByText(/E007.*확정/)).toBeVisible();

    await subject.goto("/performance");
    await subject
      .getByRole("button", { name: "내 평가 결과", exact: true })
      .click();
    await subject.locator("summary").filter({ hasText: title }).click();
    await expect(subject.getByText(feedback, { exact: true })).toBeVisible();
    await expect(
      subject.getByRole("button", { name: "평가 확정", exact: true }),
    ).toHaveCount(0);
    expect((await readWorkspace(subject)).ownResults).toContainEqual(
      expect.objectContaining({
        id,
        status: "finalized",
        result: { scores: [4], feedback },
      }),
    );
  } finally {
    await evaluatorContext.close();
    await subjectContext.close();
  }
});
