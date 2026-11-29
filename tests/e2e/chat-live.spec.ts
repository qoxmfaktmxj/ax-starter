import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import WebSocket from "ws";
import { fixturePassword } from "./login";

async function login(
  playwright: Pick<typeof import("playwright"), "request">,
  origin: string,
  username: string,
) {
  const api = await playwright.request.newContext({
    baseURL: origin,
    extraHTTPHeaders: { Origin: origin },
  });
  expect(
    (
      await api.post("/api/auth/sign-in/username", {
        data: { username, password: fixturePassword() },
      })
    ).ok(),
  ).toBeTruthy();
  return api;
}
type Event = {
  type: string;
  roomId?: string;
  message?: { body: string; seq: number };
};
async function stream(api: APIRequestContext, origin: string) {
  const { cookies } = await api.storageState();
  const socket = new WebSocket(
    origin.replace(/^http/, "ws") + "/api/chat/live",
    {
      origin,
      headers: {
        Cookie: cookies.map((c) => c.name + "=" + c.value).join("; "),
      },
      handshakeTimeout: 5000,
    },
  );
  const events: Event[] = [];
  const closed = new Promise<number>((resolve) => socket.on("close", resolve));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.terminate();
      reject(Error("Missing ready event"));
    }, 6000);
    socket.on("error", () => {
      clearTimeout(timer);
      reject(Error("Chat connection failed"));
    });
    socket.on("message", (raw) => {
      const e = JSON.parse(raw.toString()) as Event;
      events.push(e);
      if (e.type === "ready") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return { socket, events, closed };
}
async function command(api: APIRequestContext, data: Record<string, unknown>) {
  const r = await api.post("/api/chat", {
    data: { requestId: randomUUID(), ...data },
  });
  expect(r.ok()).toBeTruthy();
  return r.json();
}
test("chat pushes only committed, visible messages and reauthorizes open sessions", async ({
  playwright,
  baseURL,
}) => {
  const users: APIRequestContext[] = [];
  const sockets: WebSocket[] = [];
  try {
    for (const name of ["org-manager", "hr-admin", "purchase-buyer"])
      users.push(await login(playwright, baseURL!, name));
    const [owner, member, later] = users;
    const peers: Array<Awaited<ReturnType<typeof stream>>> = [];
    for (const api of users) {
      const peer = await stream(api, baseURL!);
      peers.push(peer);
      sockets.push(peer.socket);
    }
    async function employee(q: string) {
      const res = await owner.get("/api/chat", {
        params: { view: "people", q },
      });
      expect(res.ok()).toBeTruthy();
      return (await res.json()).people[0].id;
    }
    const { roomId } = await command(owner, {
      action: "create",
      title: "실시간 채팅 검증",
      employeeIds: [await employee("E001")],
    });
    const messages = (peer: (typeof peers)[number]) =>
      peer.events
        .filter((e) => e.type === "message" && e.roomId === roomId)
        .map((e) => [e.message!.seq, e.message!.body]);
    const first = {
      action: "send",
      roomId,
      body: "초대 전",
      requestId: randomUUID(),
    };
    const [a, b] = await Promise.all([
      command(owner, first),
      command(owner, first),
    ]);
    expect(a).toEqual(b);
    await expect.poll(() => messages(peers[1])).toEqual([[1, "초대 전"]]);
    await command(member, {
      action: "invite",
      roomId,
      employeeIds: [await employee("E008")],
      history: "sinceInvite",
    });
    await command(owner, { action: "send", roomId, body: "초대 후" });
    await expect.poll(() => messages(peers[2])).toEqual([[2, "초대 후"]]);
    await expect
      .poll(() => messages(peers[1]))
      .toEqual([
        [1, "초대 전"],
        [2, "초대 후"],
      ]);
    await later.post("/api/auth/sign-out", { data: {} });
    await command(owner, { action: "send", roomId, body: "로그아웃 후" });
    expect(await peers[2].closed).toBe(4401);
    expect(messages(peers[2])).toEqual([[2, "초대 후"]]);
    peers[1].socket.close();
    await peers[1].closed;
    await command(owner, { action: "send", roomId, body: "연결 중단 중" });
    const resumed = await stream(member, baseURL!);
    sockets.push(resumed.socket);
    const snapshot = await member.get("/api/chat", {
      params: { view: "room", roomId },
    });
    expect(
      (await snapshot.json()).messages.map((m: { seq: number }) => m.seq),
    ).toEqual([1, 2, 3, 4]);
    await command(owner, { action: "send", roomId, body: "연결 복구 후" });
    await expect.poll(() => messages(resumed)).toEqual([[5, "연결 복구 후"]]);
  } finally {
    for (const ws of sockets) ws.terminate();
    for (const api of users) {
      await api.post("/api/auth/sign-out", { data: {} });
      await api.dispose();
    }
  }
});
