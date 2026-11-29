import { randomUUID } from "node:crypto";
import { expect, test, type BrowserContext } from "@playwright/test";
import { fixturePassword } from "./login";

test("group chat keeps the inviter's per-invitation history choice after a new login", async ({
  browser,
  baseURL,
}) => {
  const contexts: BrowserContext[] = [];
  async function account(username: string) {
    const c = await browser.newContext({
      baseURL,
      extraHTTPHeaders: { Origin: baseURL! },
    });
    contexts.push(c);
    const r = await c.request.post("/api/auth/sign-in/username", {
      data: { username, password: fixturePassword() },
    });
    expect(r.ok()).toBeTruthy();
    return c;
  }
  async function change(c: BrowserContext, cmd: Record<string, unknown>) {
    const r = await c.request.post("/api/chat", {
      data: { ...cmd, requestId: randomUUID() },
    });
    expect(r.ok()).toBeTruthy();
    return r.json();
  }
  try {
    const owner = await account("org-manager"),
      member = await account("hr-admin"),
      later = await account("purchase-buyer"),
      all = await account("purchase-user");
    async function employee(q: string) {
      const r = await owner.request.get("/api/chat", {
        params: { view: "people", q },
      });
      expect(r.ok()).toBeTruthy();
      return (await r.json()).people[0].id as string;
    }
    const initial = await employee("employee1@example.invalid"),
      second = await employee("E008"),
      third = await employee("가상사원07");
    const { roomId } = await change(owner, {
      action: "create",
      title: "가상 그룹 검증",
      employeeIds: [initial],
    });
    await change(member, { action: "send", roomId, body: "초대 전 대화" });
    const params = { view: "room", roomId };
    expect((await later.request.get("/api/chat", { params })).status()).toBe(
      404,
    );
    await change(owner, {
      action: "invite",
      roomId,
      employeeIds: [second],
      history: "sinceInvite",
    });
    await change(owner, {
      action: "invite",
      roomId,
      employeeIds: [third],
      history: "all",
    });
    await change(later, { action: "send", roomId, body: "초대 후 대화" });
    async function bodies(c: BrowserContext) {
      const r = await c.request.get("/api/chat", { params });
      expect(r.ok()).toBeTruthy();
      return (await r.json()).messages.map((m: { body: string }) => m.body);
    }
    expect(await bodies(later)).toEqual(["초대 후 대화"]);
    expect(await bodies(all)).toEqual(["초대 전 대화", "초대 후 대화"]);
    await member.request.post("/api/auth/sign-out", { data: {} });
    expect((await member.request.get("/api/chat", { params })).status()).toBe(
      401,
    );
    expect(await bodies(await account("hr-admin"))).toEqual([
      "초대 전 대화",
      "초대 후 대화",
    ]);
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
  }
});
