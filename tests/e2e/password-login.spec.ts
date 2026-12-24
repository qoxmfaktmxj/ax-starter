import { expect, test } from "@playwright/test";
import { signInToEmployees, signInWithPassword } from "./login";

const INVALID = "아이디 또는 비밀번호가 올바르지 않습니다.";

test("로그인 서버 장애는 비밀번호 오류와 구분하고 재시도를 허용한다", async ({
  page,
}) => {
  await page.route("**/api/auth/sign-in/username", (route) =>
    route.fulfill({ status: 503, body: "Service Unavailable" }),
  );
  await signInWithPassword(page, "hr-admin");
  await expect(page.getByRole("alert")).toHaveText(
    "로그인 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.",
  );
  await expect(page.getByLabel("비밀번호")).toHaveAccessibleDescription("");
  await expect(
    page.getByRole("button", { name: "로그인", exact: true }),
  ).toBeEnabled();
});

test("로그인과 인증 오류 응답에 포털 보안 헤더를 적용한다", async ({
  request,
}) => {
  const login = await request.get("/login");
  const me = await request.get("/api/me");
  expect(login.status()).toBe(200);
  expect(me.status()).toBe(401);
  for (const response of [login, me]) {
    expect(response.headers()).toMatchObject({
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "strict-origin-when-cross-origin",
      "permissions-policy": "geolocation=(), microphone=(), camera=()",
    });
  }
  expect(login.headers()["content-security-policy"]).toContain(
    "form-action 'self'",
  );
});

test("hr-admin signs in with a password and sees 24 employees with salary", async ({
  page,
}) => {
  await signInToEmployees(page, "hr-admin");
  await expect(page.getByText("전체 24건")).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "월급" })).toBeVisible();
});

test("org-manager signs in with a password and sees 12 employees without salary", async ({
  page,
}) => {
  await signInToEmployees(page, "org-manager");
  await expect(page.getByText("전체 12건")).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "월급" })).toHaveCount(0);
});

for (const username of ["hr-admin", "no-such-user"]) {
  test(`${username} with a bad password stays on login with one generic error`, async ({
    page,
  }) => {
    await signInWithPassword(page, username, "wrong-password-0000");
    await expect(
      page.getByRole("alert").filter({ hasText: INVALID }),
    ).toHaveText(INVALID);
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByLabel("아이디")).toHaveAccessibleDescription(
      INVALID,
    );
    await expect(page.getByLabel("비밀번호")).toHaveAccessibleDescription(
      INVALID,
    );
    await page.getByLabel("비밀번호").fill("changed-password");
    await expect(page.getByRole("alert")).toHaveCount(0);
    const status = await page.evaluate(
      async () => (await fetch("/api/me", { cache: "no-store" })).status,
    );
    expect(status).toBe(401);
  });
}

test("inactive-user authenticates but cannot access business data", async ({
  page,
}) => {
  await signInWithPassword(page, "inactive-user");
  await expect(page).toHaveURL("/");
  await expect(
    page.getByText("업무 계정에 접근할 수 없습니다.", { exact: true }),
  ).toBeVisible();
});

test("public sign-up is refused and the account never works", async ({
  page,
}) => {
  await page.goto("/login");
  const status = await page.evaluate(
    async () =>
      (
        await fetch("/api/auth/sign-up/email", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email: "e2e-signup@example.invalid",
            password: "e2e-signup-password",
            name: "e2e",
            username: "e2e-signup",
          }),
        })
      ).status,
  );
  expect(status).toBeGreaterThanOrEqual(400);
  await signInWithPassword(page, "e2e-signup", "e2e-signup-password");
  await expect(page.getByRole("alert").filter({ hasText: INVALID })).toHaveText(
    INVALID,
  );
});
