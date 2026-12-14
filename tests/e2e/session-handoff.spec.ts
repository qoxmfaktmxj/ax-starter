import { readFileSync, writeFileSync } from "node:fs";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { signInWithPassword } from "./login";

// /api/me를 Next가 처리할 때 만든 브라우저 세션이 Caddy를 rust로 바꾼 뒤에도 그대로 쓰이는지 본다.
// 중간에 Caddy를 바꿔야 하므로 평소 e2e에서는 건너뛰고 두 번에 나눠 실행한다.
//   AX_HANDOFF_PHASE=before AX_HANDOFF_UPSTREAM=next pnpm e2e tests/e2e/session-handoff.spec.ts
//   (deploy/caddy/Caddyfile @rust에 /api/me를 넣고 portal 재시작)
//   AX_HANDOFF_PHASE=after AX_HANDOFF_UPSTREAM=rust pnpm e2e tests/e2e/session-handoff.spec.ts
const phase = process.env.AX_HANDOFF_PHASE;
const upstream = process.env.AX_HANDOFF_UPSTREAM;
const statePath = process.env.AX_HANDOFF_STATE ?? "output/session-handoff.json";

// 사원관리 화면은 /api/me로 권한을 받아 목록을 그리고, 401이면 로그인으로 보낸다.
// 같은 브라우저 쿠키로 /api/me를 한 번 더 불러 처리한 쪽과 업무 계정을 확인한다.
async function openEmployees(page: Page) {
  await page.goto("/employees");
  await expect(page.getByText("전체 24건")).toBeVisible();
  await expect(page).toHaveURL("/employees");
  const me = await page.request.get("/api/me");
  expect(me.status()).toBe(200);
  expect(me.headers()["x-ax-upstream"]).toBe(upstream);
  return ((await me.json()) as { actorId: string }).actorId;
}

test("Caddy 전환 전에 만든 세션은 전환 뒤에도 업무 화면을 연다", async ({
  browser,
  baseURL,
}) => {
  test.skip(!phase, "AX_HANDOFF_PHASE가 있을 때만 실행한다");
  if (phase === "before") {
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    await signInWithPassword(page, "hr-admin");
    await expect(page).toHaveURL("/");
    const actorId = await openEmployees(page);
    const storage = await context.storageState();
    writeFileSync(statePath, JSON.stringify({ storage, actorId }));
    await context.close();
    return;
  }
  const saved = JSON.parse(readFileSync(statePath, "utf8")) as {
    storage: Awaited<ReturnType<BrowserContext["storageState"]>>;
    actorId: string;
  };
  const context = await browser.newContext({
    baseURL,
    storageState: saved.storage,
  });
  const page = await context.newPage();
  expect(await openEmployees(page)).toBe(saved.actorId);
  await context.close();
});
