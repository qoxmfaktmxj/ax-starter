import { randomInt, randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type {
  FinanceJournal,
  FinanceWorkspace,
} from "../../packages/contracts/finance";
import { signInWithPassword } from "./login";

async function openPeriod(page: Page, month: string) {
  await page.goto("/finance");
  await page.getByRole("button", { name: "회계 마감", exact: true }).click();
  await page.getByLabel("회계기간", { exact: true }).fill(month);
  await page.getByRole("button", { name: "조회", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "마감 검토", exact: true }),
  ).toContainText(month);
}

test("서로 다른 재무 계정이 월 마감을 검토/확정하고 원장 추가 전기를 차단한다", async ({
  page,
  browser,
}) => {
  const month = randomInt(1600, 1900) + "-04";
  const postingDate = month + "-30";
  await signInWithPassword(page, "finance-manager");
  await expect(page).toHaveURL("/");
  const workspaceResponse = await page.request.get("/api/finance");
  expect(workspaceResponse.ok()).toBeTruthy();
  const workspace: FinanceWorkspace = await workspaceResponse.json();
  const cash = workspace.accounts.find((account) => account.code === "1010")!;
  const income = workspace.accounts.find((account) => account.code === "4100")!;
  const fields = {
    postingDate,
    description: "검사 월 마감 매출",
    lines: [
      { accountId: cash.id, debit: "235", credit: "0" },
      { accountId: income.id, debit: "0", credit: "235" },
    ],
  };
  const headers = { Origin: new URL(page.url()).origin };
  const draftResponse = await page.request.post("/api/finance/journals", {
    headers,
    data: { ...fields, requestId: randomUUID() },
  });
  expect(draftResponse.ok()).toBeTruthy();
  const draft: FinanceJournal = await draftResponse.json();
  const posting = await page.request.post("/api/finance/post", {
    headers,
    data: {
      id: draft.id,
      rowVersion: draft.rowVersion,
      requestId: randomUUID(),
    },
  });
  expect(posting.ok()).toBeTruthy();

  await openPeriod(page, month);
  await page.getByRole("button", { name: "검토 기록", exact: true }).click();
  await expect(
    page.getByText("마감 검토를 기록했습니다.", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "마감 확정", exact: true }),
  ).toBeDisabled();

  const second = await browser.newContext({ baseURL: headers.Origin });
  try {
    const closer = await second.newPage();
    await signInWithPassword(closer, "finance-closer");
    await expect(closer).toHaveURL("/");
    await openPeriod(closer, month);
    const evidence = closer.getByRole("region", {
      name: "마감 검토 증거 (원)",
      exact: true,
    });
    await expect(
      evidence.getByRole("row").filter({ hasText: "1010" }),
    ).toContainText("235");
    const close = closer.getByRole("button", {
      name: "마감 확정",
      exact: true,
    });
    const question = closer.getByRole("dialog", {
      name: month + " 회계기간의 마감을 확정할까요?",
    });
    await close.click();
    await question.getByRole("button", { name: "취소", exact: true }).click();
    await expect(question).toHaveCount(0);
    await expect(close).toBeFocused();
    await close.click();
    await question.getByRole("button", { name: "확인", exact: true }).click();
    await expect(
      closer.getByText("회계기간 마감을 확정했습니다.", { exact: true }),
    ).toBeVisible();
    const blocked = await closer.request.post("/api/finance/journals", {
      headers,
      data: { ...fields, requestId: randomUUID() },
    });
    expect(blocked.status()).toBe(409);
    expect(await blocked.json()).toMatchObject({ code: "PERIOD_CLOSED" });
    await closer.getByRole("button", { name: "이 기간 시산표 보기" }).click();
    await expect(closer.getByLabel("시작일")).toHaveValue(month + "-01");
    await expect(closer.getByLabel("종료일")).toHaveValue(postingDate);
    await expect(
      closer
        .getByRole("region", { name: "총계정원장 (원)" })
        .getByText(fields.description),
    ).toHaveCount(2);
  } finally {
    await second.close();
  }
});
