import { chromium } from "playwright";
const input = [];
for await (const chunk of process.stdin) input.push(chunk);
const { profile, origin, name, value, expires, chrome, page, documentId } =
  JSON.parse(Buffer.concat(input).toString());
const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: chrome,
  headless: false,
  viewport: null,
});
try {
  await ctx.addCookies([
    { name, value, url: origin, expires, httpOnly: true, sameSite: "Lax" },
  ]);
  const p = await ctx.newPage();
  await p.goto(origin + (page ?? "/approvals?box=pending"));
  if (page === "/") {
    await p
      .locator(`a[href="/approvals?box=pending&id=${documentId}"]`)
      .waitFor();
  } else {
    await p
      .getByRole("region", { name: "결재 목록", exact: true })
      .getByRole("button")
      .first()
      .waitFor();
  }
} finally {
  await ctx.close();
}
