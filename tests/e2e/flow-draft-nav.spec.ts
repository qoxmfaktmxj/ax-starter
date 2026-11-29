import { expect, test, type Page } from "@playwright/test";
import { signInWithPassword } from "./login";

async function chooseMail(page: Page, width: number) {
  if (width <= 1080)
    await page.getByRole("button", { name: "업무 메뉴", exact: true }).click();
  await page.getByRole("link", { name: "메일", exact: true }).click();
}

for (const width of [1440, 390]) {
  test(`반려 사유 작성을 취소하지 않으면 전역 메뉴와 다음 쪽 탐색을 보류한다 ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await signInWithPassword(page, "org-manager");
    const id = "deadbeef-0000-4000-8000-000000000001";
    const record = {
      id,
      title: "교육 신청 검수",
      receipt: "AX-12345678",
      kind: "education",
      status: "PENDING",
      organization: "가상 조직",
      applicant: "가상 사원",
      rowVersion: 1,
      currentStep: "결재",
      submittedAt: "2026-11-28T00:00:00Z",
      steps: [],
      allowedActions: ["decide"],
      education: {
        reason: "가상 신청 사유",
        courseCode: "ED-001",
        courseName: "교육 과정",
      },
    };
    let secondPageRequests = 0,
      writes = 0;
    await page.route("**/api/approvals?*", (r) => {
      const second =
        new URL(r.request().url()).searchParams.get("page") === "2";
      if (second) secondPageRequests++;
      return r.fulfill({
        json: { rows: second ? [] : [record], hasNext: !second },
      });
    });
    await page.route("**/api/approvals/" + id, (r) =>
      r.fulfill({ json: record }),
    );
    page.on("request", (r) => {
      if (r.url().includes("/decision") && r.method() === "POST") writes++;
    });
    await page.goto("/approvals?box=pending&id=" + id);
    const reason = page.getByLabel(/반려 사유/);
    await reason.fill("직접 쓴 반려 사유");
    for (const action of [
      () => page.getByRole("button", { name: "다음", exact: true }).click(),
      () =>
        page
          .getByRole("button", { name: "내가 처리한 건", exact: true })
          .click(),
      () => chooseMail(page, width),
    ]) {
      await action();
      const dialog = page.getByRole("dialog", { name: /저장하지 않은 변경/ });
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(reason).toBeFocused();
      await expect(reason).toHaveValue("직접 쓴 반려 사유");
      await expect(page).toHaveURL(new RegExp(id + "$"));
      expect(secondPageRequests).toBe(0);
    }
    await page.getByRole("button", { name: "다음", exact: true }).click();
    await page.getByRole("button", { name: "버리고 이동" }).click();
    await expect(reason).toHaveCount(0);
    await expect(page).toHaveURL(/\/approvals\?box=pending$/);
    expect(secondPageRequests).toBe(1);
    expect(writes).toBe(0);
  });
}
test("직접 연 조직 책임자 화면에서 탭 변경을 취소하면 후보와 포커스가 남는다", async ({
  page,
}) => {
  await signInWithPassword(page, "hr-admin");
  await page.goto("/organization?section=managers");
  const tab = page.getByRole("tab", { name: "조직 책임자" });
  await expect(tab).toHaveAttribute("aria-selected", "true");
  const proposal = page.getByRole("combobox", { name: "지정할 책임자" });
  const candidate = await proposal.evaluate(
    (select: HTMLSelectElement) =>
      [...select.options].find(
        (o) => o.value && o.value !== select.value && !o.disabled,
      )?.value,
  );
  expect(candidate).toBeTruthy();
  await proposal.selectOption(candidate!);
  let writes = 0;
  page.on("request", (r) => {
    if (
      new URL(r.url()).pathname === "/api/organization" &&
      r.method() === "POST"
    )
      writes++;
  });
  const target = page.getByRole("combobox", { name: "대상 조직" });
  const initial = await target.inputValue();
  const other = await target.evaluate(
    (select: HTMLSelectElement) =>
      [...select.options].find((o) => o.value !== select.value)?.value,
  );
  expect(other).toBeTruthy();
  await target.selectOption(other!);
  await page.keyboard.press("Escape");
  await expect(target).toHaveValue(initial);
  await expect(proposal).toHaveValue(candidate!);
  await expect(proposal).toBeFocused();
  const accounts = page.getByRole("tab", { name: "계정 연결" });
  await accounts.click();
  await page.getByRole("button", { name: "계속 편집" }).click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
  await expect(proposal).toHaveValue(candidate!);
  await expect(proposal).toBeFocused();
  await accounts.click();
  await page.getByRole("button", { name: "버리고 이동" }).click();
  await expect(page).toHaveURL(/section=accounts$/);
  await expect(accounts).toHaveAttribute("aria-selected", "true");
  expect(writes).toBe(0);
});
test("모바일 메일 작성에서 폴더 변경, 전역 이동 취소 후 제목과 본문이 유지된다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signInWithPassword(page, "hr-admin");
  await page.goto("/mail");
  await page.getByRole("button", { name: "메일 쓰기" }).click();
  const body = page.getByLabel("본문");
  await page.getByLabel("제목").fill("임시 제목");
  await body.fill("아직 보내지 않은 본문");
  await page
    .getByRole("group", { name: "편지함 선택" })
    .getByRole("button", { name: "보낸편지함" })
    .click();
  await page.getByRole("button", { name: "계속 편집" }).click();
  await expect(body).toBeFocused();
  await expect(body).toHaveValue("아직 보내지 않은 본문");
  await expect(page.getByLabel("제목")).toHaveValue("임시 제목");
  await page.getByRole("button", { name: "업무 메뉴", exact: true }).click();
  await page.getByRole("link", { name: "구매요청", exact: true }).click();
  await page.getByRole("button", { name: "버리고 이동" }).click();
  await expect(page).toHaveURL("/purchasing");
});
test("로그아웃 실패 시 작성한 메일과 새로고침 경고가 유지된다", async ({
  page,
}) => {
  await signInWithPassword(page, "hr-admin");
  await page.goto("/mail");
  await page.getByRole("button", { name: "메일 쓰기" }).click();
  await page.getByLabel("제목", { exact: true }).fill("미발송 메일");
  await page.getByLabel("본문").fill("로그아웃 실패 후에도 남는 본문");
  await page.route("**/api/auth/sign-out", (route) =>
    route.fulfill({ status: 503, json: { error: "unavailable" } }),
  );
  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.getByRole("button", { name: "버리고 이동" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "로그아웃",
  );
  await expect(page).toHaveURL("/mail");
  await expect(page.getByLabel("본문")).toHaveValue(
    "로그아웃 실패 후에도 남는 본문",
  );
  const unloadWasCancelled = await page.evaluate(
    () =>
      !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
  );
  expect(unloadWasCancelled).toBe(true);
  await page.route("**/api/me", (route) =>
    route.fulfill({ status: 401, json: { code: "UNAUTHORIZED" } }),
  );
  await page.getByRole("button", { name: "로그아웃" }).click();
  await page.getByRole("button", { name: "버리고 이동" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "세션이 만료",
  );
  await expect(page.getByLabel("본문")).toHaveValue(
    "로그아웃 실패 후에도 남는 본문",
  );
  await expect(page.getByLabel("본문")).toHaveAttribute("readonly", "");
  await page.getByRole("button", { name: "입력 버리고 로그인" }).click();
  await expect(page).toHaveURL("/login");
});

test("메일 전송 중 세션 만료 시 직접 쓴 내용을 복사한 뒤 로그인한다", async ({
  page,
}) => {
  await signInWithPassword(page, "hr-admin");
  await page.goto("/mail");
  await page.getByRole("button", { name: "메일 쓰기" }).click();
  await page.getByLabel("받는 사람").fill("fixture@example.test");
  await page.getByLabel("제목", { exact: true }).fill("복사할 제목");
  await page.getByLabel("본문").fill("복사할 본문");
  await page.route("**/api/mail", (route) =>
    route.fulfill({ status: 401, json: { message: "로그인이 필요합니다" } }),
  );
  await page.getByRole("button", { name: "보내기", exact: true }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "세션이 만료",
  );
  await expect(page.getByLabel("본문")).toHaveValue("복사할 본문");
  await expect(page.getByLabel("본문")).toHaveAttribute("readonly", "");
  await expect(
    page.getByRole("button", { name: "보내기", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "입력 버리고 로그인" }).click();
  await expect(page).toHaveURL("/login");
});
