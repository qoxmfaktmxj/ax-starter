import assert from "node:assert/strict";
import { employeeFlow } from "./employee-flow.ts";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, devices } from "playwright";

const origin = process.env.AX_TEST_ORIGIN ?? "http://localhost:3194";
assert.equal(
  (await (await fetch(origin + "/api/runtime-config")).json()).profile,
  "test",
);
const chrome = await chromium.launch({ channel: "chrome" });
try {
  const mobile = await chrome.newContext({
    ...devices["Pixel 7"],
    baseURL: origin,
  });
  const page = await mobile.newPage();
  await page.goto("/login");
  await page.getByLabel("아이디").fill("org-manager");
  await page.getByLabel("비밀번호").fill(process.env.LOCAL_FIXTURE_PASSWORD);
  await page.getByRole("button", { name: "로그인", exact: true }).click();
  await page.getByRole("heading", { name: "그룹웨어", exact: true }).waitFor();
  await page.goto("/approvals?box=pending");
  await page
    .getByRole("heading", { name: "내 결재함", exact: true })
    .first()
    .waitFor();
  await page.goto("/chat");
  await page.getByRole("heading", { name: "채팅", exact: true }).waitFor();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const check = await page.evaluate(async () => {
    const manifest = await (
      await fetch(document.querySelector("link[rel=manifest]").href)
    ).json();
    const cache = await caches.open("ax-workspace-offline-v1");
    return {
      id: manifest.id,
      startUrl: manifest.start_url,
      display: manifest.display,
      cache: (await cache.keys()).map((r) => new URL(r.url).pathname),
      overflow: document.documentElement.scrollWidth > innerWidth,
    };
  });
  assert.deepEqual(check, {
    id: "/",
    startUrl: "/",
    display: "standalone",
    cache: ["/pwa/offline.html"],
    overflow: false,
  });
  await mobile.setOffline(true);
  await page.reload();
  await page
    .getByRole("heading", { name: "네트워크 연결을 확인하세요" })
    .waitFor();
  assert.equal(
    await page.evaluate(async () => {
      try {
        await fetch("/api/me");
        return true;
      } catch {
        return false;
      }
    }),
    false,
  );
  await mobile.setOffline(false);
  await page.getByRole("link", { name: "다시 연결" }).click();
  await page.getByRole("heading", { name: "그룹웨어", exact: true }).waitFor();
  console.log(
    "모바일 터치 화면 로그인, 결재, 채팅, 오프라인 안내, 업무 API 캐시 제외, 재접속 통과",
  );
  await mobile.close();
} finally {
  await chrome.close();
}
const profile = await mkdtemp(join(tmpdir(), "ax-pwa-install-"));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: "chrome",
  headless: false,
  viewport: null,
  args: ["--no-first-run", "--no-default-browser-check"],
});
const cdp = await ctx.newCDPSession(ctx.pages()[0]);
const app = { manifestId: origin + "/" };
// 비로그인 상태의 홈은 로그인으로 이동하므로 설치 정보는 같은 매니페스트를 제공하는 로그인 화면에서 읽는다.
const installUrl = origin + "/login";
let installed = false;
try {
  await ctx.pages()[0].goto(installUrl);
  await ctx
    .pages()[0]
    .evaluate(() => navigator.serviceWorker.ready.then(() => true));
  const { installabilityErrors } = await cdp.send(
    "Page.getInstallabilityErrors",
  );
  assert.deepEqual(installabilityErrors, []);
  await cdp.send("PWA.install", {
    ...app,
    installUrlOrBundleUrl: installUrl,
  });
  installed = true;
  await cdp.send("PWA.changeAppUserSettings", {
    ...app,
    displayMode: "standalone",
  });
  const { windowId: browserWindow } = await cdp.send(
    "Browser.getWindowForTarget",
  );
  const { targetId } = await cdp.send("PWA.launch", app);
  const { windowId: appWindow } = await cdp.send("Browser.getWindowForTarget", {
    targetId,
  });
  assert.notEqual(
    browserWindow,
    appWindow,
    "설치한 앱은 브라우저와 다른 창에서 실행",
  );
  const standalone = await new Promise((resolve, reject) => {
    const start = Date.now();
    async function check() {
      for (const page of ctx.pages())
        if (
          await page
            .evaluate(() => matchMedia("(display-mode: standalone)").matches)
            .catch(() => false)
        ) {
          resolve(page);
          return;
        }
      if (Date.now() - start > 20000) {
        reject(Error("설치된 독립 실행 창을 찾을 수 없습니다."));
        return;
      }
      setTimeout(check, 200);
    }
    void check();
  });
  const device = await ctx.newCDPSession(standalone);
  await device.send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await device.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await standalone.getByLabel("아이디").fill("org-manager");
  await standalone
    .getByLabel("비밀번호")
    .fill(process.env.LOCAL_FIXTURE_PASSWORD);
  await standalone.getByRole("button", { name: "로그인", exact: true }).click();
  await standalone
    .getByRole("heading", { name: "그룹웨어", exact: true })
    .waitFor();
  await employeeFlow(standalone, origin, "E004", { mobile: true });
  console.log(
    "설치형 PWA 390px 터치 화면 사원 검색, 상세 수정, 저장과 재조회 확인",
  );
} finally {
  try {
    if (installed) await cdp.send("PWA.uninstall", app);
  } finally {
    await ctx.close();
  }
}
