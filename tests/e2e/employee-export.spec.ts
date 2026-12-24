import { expect, test } from "@playwright/test";
import { signInToEmployees } from "./login";

test("출력 응답을 잃고 다시 누르면 같은 요청 번호로 보낸다", async ({
  page,
}) => {
  await signInToEmployees(page, "hr-admin");
  const sent: string[] = [];
  // 출력 작업을 실제로 만들지 않는다. 첫 응답만 잃은 것으로 처리한다.
  await page.route("**/api/exports", async (route) => {
    sent.push(route.request().postDataJSON().requestId);
    if (sent.length === 1) await route.abort("failed");
    else
      await route.fulfill({
        status: 202,
        json: { jobId: crypto.randomUUID(), status: "FAILED" },
      });
  });
  const excel = page
    .getByRole("group", { name: "목록 내보내기" })
    .getByRole("button", { name: "Excel" });
  for (const count of [1, 2, 3]) {
    await excel.click();
    await expect.poll(() => sent.length).toBe(count);
    await expect(excel).toBeEnabled();
  }
  expect(sent[1]).toBe(sent[0]);
  // 접수된 뒤의 요청은 새 출력이다.
  expect(sent[2]).not.toBe(sent[1]);
});
