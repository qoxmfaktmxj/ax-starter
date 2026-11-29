import { expect, test, type Page } from "@playwright/test";
import { signInWithPassword } from "./login";
async function verifyLostSignOut(page: Page, raw: string, mobile = false) {
  await page.route("**/api/auth/sign-out", async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.abort("failed");
  });
  if (mobile)
    await page.getByRole("button", { name: "업무 메뉴", exact: true }).click();
  await page.getByRole("button", { name: "로그아웃", exact: true }).click();
  await page.getByRole("button", { name: "버리고 이동", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: /세션이 만료되었습니다/ }),
  ).toBeFocused();
  const copy = page.getByRole("textbox", { name: "내용", exact: true });
  await expect(copy).toHaveAttribute("readonly", "");
  await expect(copy).toHaveValue(raw);
  await expect(
    page.getByRole("link", { name: "메일", exact: true }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(
      () =>
        !window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    ),
  ).toBe(true);
  await page.getByRole("button", { name: "입력 버리고 로그인" }).click();
  await expect(page).toHaveURL("/login");
}

test("구매 초안은 저장 검증 실패 후 수정을 마친 경우에만 메일로 이동한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInWithPassword(page, "purchase-user");
  await page.goto("/purchasing");
  await page.getByRole("button", { name: "새 구매요청" }).click();
  const first = page.getByRole("combobox", { name: "품목 1", exact: true });
  await first.selectOption({ index: 1 });
  const selected = await first.inputValue();
  await page.getByRole("button", { name: "품목 추가" }).click();
  const second = page.getByRole("combobox", { name: "품목 2", exact: true });
  await second.selectOption(selected);
  let posts = 0;
  page.on("request", (req) => {
    if (
      new URL(req.url()).pathname === "/api/purchase-requests" &&
      req.method() === "POST"
    )
      posts++;
  });
  await page.getByRole("link", { name: "메일", exact: true }).click();
  await page.getByRole("button", { name: "저장 후 이동" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText(
    "품목 중복",
  );
  await expect(second).toBeFocused();
  expect(posts).toBe(0);
  await second.selectOption({ index: 2 });
  await page.getByRole("button", { name: "저장 후 이동" }).click();
  await expect(page).toHaveURL("/mail");
  expect(posts).toBe(1);
});
test("모바일에서 입고 입력을 보존하고 유실된 등록 응답을 같은 키로 재확인한다", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(150000);
  const headers = { Origin: baseURL! };
  const contexts: import("@playwright/test").BrowserContext[] = [];
  async function actor(name: string) {
    const c = await browser.newContext({ baseURL, reducedMotion: "reduce" });
    contexts.push(c);
    const p = await c.newPage();
    await signInWithPassword(p, name);
    await expect(p).toHaveURL("/");
    return p;
  }
  async function post(p: typeof page, url: string, data: object) {
    const response = await p.request.post(url, {
      headers,
      data: { requestId: crypto.randomUUID(), ...data },
    });
    expect(response.ok(), response.status() + " " + url).toBe(true);
    return response.json();
  }
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await signInWithPassword(page, "purchase-buyer");
    await expect(page).toHaveURL("/");
    const owner = await actor("purchase-user"),
      first = await actor("org-manager"),
      last = await actor("purchase-manager");
    const { items } = await (
      await owner.request.get("/api/purchase-requests")
    ).json();
    const sourceLineId = crypto.randomUUID();
    const draft = await post(owner, "/api/purchase-requests", {
      lines: [{ id: sourceLineId, itemId: items[0].id, quantity: 20 }],
    });
    const review = await (
      await owner.request.get("/api/purchase-requests/" + draft.id + "/review")
    ).json();
    const approval = await post(
      owner,
      "/api/purchase-requests/" + draft.id + "/submit",
      { rowVersion: draft.rowVersion, reviewToken: review.reviewToken },
    );
    let revision = approval.rowVersion;
    for (const p of [first, last]) {
      const result = await post(
        p,
        "/api/approvals/" + approval.id + "/decision",
        { decision: "APPROVED", rowVersion: revision },
      );
      revision = result.rowVersion;
    }
    const { suppliers } = await (
      await page.request.get("/api/purchase-orders")
    ).json();
    const base = "/api/purchase-requests/" + approval.id;
    const make = async (supplierId: string) => {
      const order = await post(page, base + "/orders", {
        supplierId,
        lines: [{ sourceLineId, quantity: 10 }],
      });
      await post(page, base + "/fulfillment", {
        action: "confirm",
        orderId: order.id,
      });
      return order;
    };
    const a = await make(suppliers[0].id),
      b = await make(suppliers[1].id);
    await page.goto("/purchase-orders");
    await page
      .getByRole("button", { name: new RegExp(approval.receipt) })
      .click();
    const form = (number: string) =>
      page.getByRole("form", { name: "발주 및 입고 " + number });
    const fa = form(a.number),
      fb = form(b.number);
    await fb.getByLabel("입고 위치").fill("WH-B");
    await fb.getByLabel("입고 수량").fill("10");
    await page.getByRole("button", { name: "업무 메뉴", exact: true }).click();
    await page.getByRole("link", { name: "메일", exact: true }).click();
    await page.getByRole("button", { name: "계속 편집" }).click();
    await expect(fb.getByLabel("입고 수량")).toBeFocused();
    await fa.getByLabel("입고 위치").fill("WH-A");
    await fa.getByLabel("입고 수량").fill("1");
    await fa.getByRole("button", { name: "입고 등록" }).click();
    await expect(fa.getByLabel("입고 수량")).toHaveValue("");
    await expect(fb.getByLabel("입고 수량")).toHaveValue("10");
    await expect(fb.getByLabel("입고 위치")).toHaveValue("WH-B");
    const sent: string[] = [],
      ids: string[] = [];
    await page.route("**/fulfillment", async (route) => {
      if (route.request().postDataJSON().orderId !== b.id) {
        await route.continue();
        return;
      }
      sent.push(route.request().postData()!);
      const saved = await route.fetch();
      expect(saved.ok()).toBe(true);
      ids.push((await saved.json()).id);
      if (sent.length === 1) await route.abort("failed");
      else await route.fulfill({ response: saved });
    });
    await fb.getByRole("button", { name: "입고 등록" }).click();
    const retry = fb.getByRole("button", { name: "등록 결과 확인" });
    await expect(retry).toBeVisible();
    await fa.getByLabel("입고 위치").fill("WH-A");
    await fa.getByLabel("입고 수량").fill("2");
    await fa.getByRole("button", { name: "입고 등록" }).click();
    await expect(fa.getByLabel("입고 수량")).toHaveValue("");
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(fb).toContainText("입고 완료");
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe(sent[1]);
    expect(ids[0]).toBe(ids[1]);
    const register = await (
      await page.request.get("/api/purchase-receipts")
    ).json();
    expect(
      register.rows.filter((r: { number: string }) => r.number === b.number),
    ).toHaveLength(1);
    await fa.getByLabel("입고 위치").fill("WH-미등록");
    await fa.getByLabel("입고 수량").fill("1");
    await verifyLostSignOut(page, "WH-미등록 / 1", true);
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});
test("구매 저장 중 401은 이동을 취소하고 입력한 수량만 복사할 수 있게 한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInWithPassword(page, "purchase-user");
  await page.goto("/purchasing");
  await page.getByRole("button", { name: "새 구매요청" }).click();
  await page.getByLabel("수량 1", { exact: true }).fill("37");
  await page.route("**/api/purchase-requests", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 401, json: { code: "SESSION_EXPIRED" } })
      : route.continue(),
  );
  await page.getByRole("link", { name: "메일", exact: true }).click();
  await page.getByRole("button", { name: "저장 후 이동" }).click();
  await expect(
    page.getByRole("heading", { name: /세션이 만료되었습니다/ }),
  ).toBeFocused();
  await expect(page.getByRole("textbox", { name: "내용" })).toHaveValue("37");
  await expect(
    page.getByRole("link", { name: "메일", exact: true }),
  ).toHaveCount(0);
  await expect(page).toHaveURL("/purchasing");
  await page.getByRole("button", { name: "입력 버리고 로그인" }).click();
  await expect(page).toHaveURL("/login");
});
test("다른 탭에서 저장한 구매 초안은 충돌 후 원문과 이동 취소를 보존한다", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInWithPassword(page, "purchase-user");
  await expect(page).toHaveURL("/");
  const headers = { Origin: baseURL! };
  const { items } = await (
    await page.request.get("/api/purchase-requests")
  ).json();
  const line = { id: crypto.randomUUID(), itemId: items[0].id, quantity: 1 };
  const created = await page.request.post("/api/purchase-requests", {
    headers,
    data: { requestId: crypto.randomUUID(), lines: [line] },
  });
  expect(created.ok()).toBe(true);
  const { id, rowVersion } = await created.json();
  await page.goto("/purchasing?draft=" + id);
  const qty = page.getByLabel("수량 1", { exact: true });
  await expect(qty).toHaveValue("1");
  await qty.fill("2");
  const other = await page.request.post("/api/purchase-requests", {
    headers,
    data: {
      requestId: crypto.randomUUID(),
      id,
      rowVersion,
      lines: [{ ...line, quantity: 3 }],
    },
  });
  expect(other.ok()).toBe(true);
  await page.getByRole("link", { name: "메일", exact: true }).click();
  const conflict = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/purchase-requests") &&
      r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "저장 후 이동" }).click();
  expect((await conflict).status()).toBe(409);
  await expect(qty).toHaveValue("2");
  await page
    .getByRole("group", { name: "저장 후 이동" })
    .getByRole("button", { name: "계속 편집" })
    .click();
  await expect(qty).toHaveValue("2");
  await expect(page).toHaveURL("/purchasing?draft=" + id);
  await verifyLostSignOut(page, "2");
});

test("결재선 로그아웃 응답 유실 시 편집하거나 추가한 단계 이름만 복사한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInWithPassword(page, "hr-admin");
  await page.goto("/approval-policies");
  const labels = page.getByRole("textbox", { name: /단계 이름/ });
  await labels.first().fill("확인자 초안");
  await page.getByRole("button", { name: "단계 추가" }).click();
  await labels.last().fill("추가 담당자 초안");
  await verifyLostSignOut(page, "확인자 초안\n추가 담당자 초안");
});
