import { randomInt, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type {
  FinanceAccount,
  FinanceJournal,
  FinanceWorkspace,
} from "../../packages/contracts/finance";
import { signInWithPassword } from "./login";

test("은행 거래를 등록하여 전기 원장과 연결하고 미대사 차이를 확인한다", async ({
  page,
}) => {
  const suffix = String(randomInt(100000000, 1000000000));
  const postingDate = "2004-04-02";
  const reference = "검사 은행 " + suffix;
  await signInWithPassword(page, "finance-manager");
  await expect(page).toHaveURL("/");
  const headers = { Origin: new URL(page.url()).origin };
  const accountResponse = await page.request.post("/api/finance/accounts", {
    headers,
    data: {
      code: "6" + suffix,
      name: reference,
      type: "ASSET",
      active: true,
      isBank: true,
      requestId: randomUUID(),
    },
  });
  expect(accountResponse.ok()).toBeTruthy();
  const bank: FinanceAccount = await accountResponse.json();
  const workspaceResponse = await page.request.get("/api/finance");
  expect(workspaceResponse.ok()).toBeTruthy();
  const workspace: FinanceWorkspace = await workspaceResponse.json();
  const income = workspace.accounts.find((account) => account.code === "4100")!;
  const draftResponse = await page.request.post("/api/finance/journals", {
    headers,
    data: {
      postingDate,
      description: reference,
      requestId: randomUUID(),
      lines: [
        { accountId: bank.id, debit: "534", credit: "0" },
        { accountId: income.id, debit: "0", credit: "534" },
      ],
    },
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

  await page.goto("/finance");
  await page.getByRole("button", { name: "은행 대사", exact: true }).click();
  await page
    .getByRole("combobox", { name: "은행 계정", exact: true })
    .selectOption(bank.id);
  await page.getByLabel("시작일", { exact: true }).fill("2004-04-01");
  await page.getByLabel("종료일", { exact: true }).fill("2004-04-30");
  await page.getByRole("button", { name: "조회", exact: true }).click();
  const summary = page.getByRole("region", {
    name: "미대사 잔액 (원)",
    exact: true,
  });
  await expect(
    summary.getByRole("row").filter({ hasText: "미대사 순차이" }),
  ).toContainText("-534");

  const register = page.getByRole("region", {
    name: "은행 거래 등록",
    exact: true,
  });
  await register.getByLabel("은행 거래일").fill("2004-04-03");
  await register.getByLabel("참조번호").fill(reference);
  await register.getByLabel("금액 (원)").fill("534");
  await register
    .getByRole("button", { name: "은행 거래 저장", exact: true })
    .click();
  await expect(
    page.getByText("은행 거래를 등록했습니다.", { exact: true }),
  ).toBeVisible();
  const list = page.getByRole("region", {
    name: "은행 거래 목록",
    exact: true,
  });
  await list.getByRole("button", { name: reference, exact: true }).click();
  const matches = page.getByRole("region", {
    name: "전기 원장 행 연결",
    exact: true,
  });
  await expect(
    matches.getByRole("row").filter({ hasText: draft.number }),
  ).toContainText(postingDate);
  await matches
    .getByRole("button", { name: "이 원장 행과 대사", exact: true })
    .click();
  await expect(
    page.getByText("은행 거래와 원장 행을 대사했습니다.", { exact: true }),
  ).toBeVisible();
  await expect(
    list.getByRole("row").filter({ hasText: reference }),
  ).toContainText("대사 완료");
  await expect(
    summary
      .getByRole("row")
      .filter({ hasText: "미대사 순차이" })
      .getByRole("cell", { name: "0", exact: true }),
  ).toBeVisible();
});
