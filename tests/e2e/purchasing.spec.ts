import { openWorkspacePage } from "./workspace-navigation";
import { expect, test, type BrowserContext } from "@playwright/test";
import { signInWithPassword } from "./login";

test("구매요청 2단계 승인 후 공급사 A와 B로 행별 분할 발주한다", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(150000);
  const contexts: BrowserContext[] = [];
  async function login(username: string) {
    const c = await browser.newContext({
      baseURL,
      reducedMotion: "reduce",
      viewport: { width: 320, height: 740 },
    });
    contexts.push(c);
    const p = await c.newPage();
    await signInWithPassword(p, username);
    await expect(p).toHaveURL("/");
    return p;
  }
  try {
    const user = await login("purchase-user"),
      first = await login("org-manager"),
      last = await login("purchase-manager"),
      buyer = await login("purchase-buyer");
    await openWorkspacePage(user, "구매요청");
    await user.getByRole("button", { name: "새 구매요청" }).click();
    await user
      .getByRole("combobox", { name: "품목 1", exact: true })
      .selectOption({ label: "IT-001 / 노트북 (대)" });
    await user.getByLabel("수량 1", { exact: true }).fill("10");
    await user.getByRole("button", { name: "품목 추가" }).click();
    await user
      .getByRole("combobox", { name: "품목 2", exact: true })
      .selectOption({ label: "IT-002 / 도킹스테이션 (개)" });
    await user.getByLabel("수량 2", { exact: true }).fill("0");
    await user.getByRole("button", { name: "검토하기" }).click();
    await expect(
      user.getByRole("alert").filter({ hasText: "양의 정수" }),
    ).toBeVisible();
    await user.getByLabel("수량 2", { exact: true }).fill("4");
    await user.getByRole("button", { name: "검토하기" }).click();
    await expect(
      user.getByRole("heading", { name: "구매요청 검토" }),
    ).toBeVisible();
    await expect(user.getByText(/구매 책임자 \/ /)).toBeVisible();
    await user.getByRole("button", { name: "상신하기" }).press("Enter");
    const detail = user.getByRole("region", { name: "접수 상세" });
    await expect(detail).toContainText("조직 책임자 결재 대기");
    const receipt = await detail.getByText(/^AX-\d+$/).innerText(),
      id = new URL(user.url()).searchParams.get("id")!;
    expect(
      (
        await buyer.request.get("/api/purchase-requests/" + id + "/orders")
      ).status(),
    ).toBe(404);
    expect((await last.request.get("/api/approvals/" + id)).status()).toBe(404);
    for (const [p, stage] of [
      [first, "구매 책임자 결재 대기"],
      [last, "승인 완료"],
    ] as const) {
      await openWorkspacePage(p, "내 결재함");
      await p.getByRole("button", { name: new RegExp(receipt) }).click();
      await expect(p.getByRole("region", { name: "접수 상세" })).toContainText(
        "10대",
      );
      await p.getByRole("button", { name: "승인", exact: true }).click();
      await expect(p.getByRole("region", { name: "접수 상세" })).toContainText(
        stage,
      );
    }
    await openWorkspacePage(buyer, "발주 대기");
    await buyer.getByRole("button", { name: new RegExp(receipt) }).click();
    const pane = buyer.getByRole("region", { name: "발주 배정" });
    await pane.getByRole("button", { name: "배정 검토" }).click();
    await expect(
      pane.getByRole("combobox", { name: "발주 공급사" }),
    ).toBeFocused();
    await expect(pane.getByRole("alert")).toHaveText(
      "발주 공급사를 선택하세요.",
    );

    await pane
      .getByRole("combobox", { name: "발주 공급사", exact: true })
      .selectOption({ label: "SUP-A / 가상 공급사 A" });
    await pane.getByLabel("노트북 배정 수량").fill("11");
    await pane.getByRole("button", { name: "배정 검토" }).click();
    await expect(pane.getByLabel("노트북 배정 수량")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await pane.getByLabel("노트북 배정 수량").fill("6");
    await pane.getByLabel("도킹스테이션 배정 수량").fill("4");
    await pane.getByRole("button", { name: "배정 검토" }).click();
    await expect(
      pane.getByRole("heading", { name: "발주 초안 확인" }),
    ).toBeFocused();
    await pane.getByRole("button", { name: "다시 수정" }).press("Enter");
    await expect(pane.getByRole("button", { name: "배정 검토" })).toBeFocused();
    await pane.getByRole("button", { name: "배정 검토" }).press("Enter");
    await pane.getByRole("button", { name: "발주 초안 생성" }).press("Enter");
    await expect(pane).toContainText("부분 전환");
    await expect(pane).toContainText("잔량 4대");
    await pane
      .getByRole("combobox", { name: "발주 공급사", exact: true })
      .selectOption({ label: "SUP-B / 가상 공급사 B" });
    await pane.getByLabel("노트북 배정 수량").fill("4");
    await pane.getByRole("button", { name: "배정 검토" }).click();
    await pane.getByRole("button", { name: "발주 초안 생성" }).click();
    await expect(pane).toContainText("전환 완료");
    const fulfillment = pane
      .getByRole("form", { name: /발주 및 입고/ })
      .first();
    await fulfillment.getByRole("button", { name: "발주 확정" }).click();
    await fulfillment.getByLabel("입고 위치").fill("WH-TEST");
    await fulfillment.getByLabel("입고 수량").fill("1");
    await buyer.route(
      "**/fulfillment",
      (route) =>
        route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            message: "미입고 수량이 변경되었습니다. 잔량을 확인하세요.",
          }),
        }),
      { times: 1 },
    );
    await fulfillment.getByRole("button", { name: "입고 등록" }).click();
    await expect(fulfillment.getByRole("alert")).toContainText("잔량");
    await expect(fulfillment.getByLabel("입고 위치")).toHaveValue("WH-TEST");
    await expect(fulfillment.getByLabel("입고 수량")).toHaveValue("1");
    await fulfillment.getByRole("button", { name: "입고 등록" }).click();
    await expect(fulfillment.locator("option").first()).toContainText(
      /미입고 [35]/,
    );
    expect(
      await buyer.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    await buyer.screenshot({
      path: test.info().outputPath("orders-mobile.png"),
      fullPage: true,
    });
    await buyer.setViewportSize({ width: 1440, height: 900 });
    await buyer.screenshot({
      path: test.info().outputPath("orders-desktop.png"),
      fullPage: true,
    });
    await user.reload();
    await expect(detail).toContainText("SUP-A");
    await expect(detail).toContainText("SUP-B");
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});
test("관리 화면에서 구매 결재선을 미리 보고 새 버전을 적용한다", async ({
  page,
}) => {
  await signInWithPassword(page, "hr-admin");
  await openWorkspacePage(page, "결재선 관리");
  await page
    .getByRole("combobox", { name: "업무 유형", exact: true })
    .selectOption("purchase");
  await page
    .getByRole("combobox", { name: "미리볼 신청 계정", exact: true })
    .selectOption("55555555-5555-4555-8555-555555555555");
  await page.getByRole("button", { name: "결재선 미리보기" }).click();
  await expect(
    page.getByRole("heading", { name: "적용할 결재선" }),
  ).toBeVisible();
  const prior = Number(
    (await page.getByText(/^버전 \d+$/).innerText()).split(" ")[1],
  );
  await page.getByRole("button", { name: "새 버전 적용" }).click();
  await expect(
    page.getByText("버전 " + (prior + 1), { exact: true }),
  ).toBeVisible();
});

test("회수한 구매요청 복사 응답을 잃어도 같은 초안을 한 번만 만들고 재로그인해 이어 쓴다", async ({
  page,
  browser,
  baseURL,
}) => {
  await signInWithPassword(page, "purchase-user");
  await expect(page).toHaveURL("/");
  const headers = { Origin: baseURL! };
  const workspace = await (
    await page.request.get("/api/purchase-requests")
  ).json();
  const item = workspace.items[0];
  const saved = await page.request.post("/api/purchase-requests", {
    headers,
    data: {
      requestId: crypto.randomUUID(),
      lines: [{ id: crypto.randomUUID(), itemId: item.id, quantity: 3 }],
    },
  });
  expect(saved.ok()).toBe(true);
  const draft = await saved.json();
  const review = await (
    await page.request.get("/api/purchase-requests/" + draft.id + "/review")
  ).json();
  const posted = await page.request.post(
    "/api/purchase-requests/" + draft.id + "/submit",
    {
      headers,
      data: {
        requestId: crypto.randomUUID(),
        rowVersion: draft.rowVersion,
        reviewToken: review.reviewToken,
      },
    },
  );
  expect(posted.ok()).toBe(true);
  const receipt = await posted.json();
  await page.goto("/approvals?box=mine&id=" + receipt.id);
  await page.getByRole("button", { name: "신청 회수" }).click();
  const copy = page.getByRole("button", { name: "복사해 새로 작성" });
  const payloads: string[] = [];
  await page.route("**/api/purchase-requests", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    payloads.push(route.request().postData()!);
    if (payloads.length === 1) {
      const written = await route.fetch();
      expect(written.ok()).toBe(true);
      await route.abort("failed");
    } else await route.continue();
  });
  await copy.click();
  await expect(
    page.getByRole("alert").filter({ hasText: "결과를 확인하지 못했습니다" }),
  ).toBeVisible();
  await copy.click();
  await expect(
    page.getByRole("heading", { name: "구매요청 작성" }),
  ).toBeVisible();
  const url = page.url();
  expect(payloads).toHaveLength(2);
  expect(payloads[0]).toBe(payloads[1]);
  const fresh = await browser.newContext({ baseURL, reducedMotion: "reduce" });
  try {
    const p = await fresh.newPage();
    await signInWithPassword(p, "purchase-user");
    await expect(p).toHaveURL("/");
    await p.goto(url);
    await expect(p.getByRole("spinbutton", { name: "수량 1" })).toHaveValue(
      "3",
    );
    await expect(
      p.getByRole("combobox", { name: "품목 1", exact: true }),
    ).toHaveValue(item.id);
  } finally {
    await fresh.close();
  }
});

test("견적 비교와 구매 반품의 선택 안내 문구는 패널 제목과 같은 안쪽 여백을 둔다", async ({
  page,
}) => {
  await signInWithPassword(page, "purchase-buyer");
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const [path, panel, hint] of [
    ["/purchase-rfqs", "견적 비교", "비교할 견적 요청을 목록에서 선택하세요."],
    ["/purchase-returns", "구매 반품", "반품할 입고를 목록에서 선택하세요."],
  ]) {
    await page.goto(path);
    const region = page.getByRole("region", { name: panel, exact: true });
    const text = region.getByText(hint, { exact: true });
    await expect(text).toBeVisible();
    const box = (await region.boundingBox())!;
    // 블록 상자가 아니라 실제 글자의 시작 위치를 잰다.
    const start = await text.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect().x;
    });
    expect(start - box.x).toBeGreaterThanOrEqual(16);
  }
});
