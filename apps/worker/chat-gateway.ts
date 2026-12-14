import { createServer } from "node:http";
import { Client as PgClient } from "pg";
import { WebSocket, WebSocketServer } from "ws";
import { chatSignal, type ChatSignal } from "../../packages/contracts/chat";
import {
  ApiError,
  resolveRequestContext,
} from "../../packages/server/auth/context";
import {
  chatChannel,
  chatDelivery,
  chatIdentity,
  liveRecipients,
} from "../../packages/server/chat/service";
import { logger } from "../../packages/server/logger";
import { appOrigin } from "../../packages/server/runtime";

type Peer = {
  ws: WebSocket;
  headers: Headers;
  actorId: string;
  employeeId: string;
  alive: boolean;
};
function closeFor(ws: WebSocket, error: unknown) {
  const status = error instanceof ApiError ? error.status : 0;
  ws.close(status === 401 ? 4401 : status === 403 ? 4403 : 1011);
}
async function session(peer: Peer) {
  const ctx = await resolveRequestContext(peer.headers);
  if (
    ctx.principal.kind !== "user" ||
    ctx.principal.actorId !== peer.actorId ||
    ctx.principal.employeeId !== peer.employeeId
  )
    throw new ApiError(403, "FORBIDDEN", "채팅 계정이 변경되었습니다.");
  return ctx;
}
export async function startChatGateway() {
  const server = createServer((_, res) => {
    res.writeHead(426);
    res.end();
  });
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 1024,
    perMessageDeflate: false,
  });
  const peers = new Set<Peer>();
  let database: PgClient | undefined;
  let listening = false,
    stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let tail = Promise.resolve();
  let pending = 0;

  async function dispatch(event: ChatSignal, clients: Peer[]) {
    if (!clients.length) return;
    if (event.kind === "read" || event.kind === "notifications")
      clients = clients.filter((p) => p.employeeId === event.employeeId);
    if (event.kind === "room" || event.kind === "message") {
      const recipients = new Set(
        (
          await liveRecipients(event.roomId, [
            ...new Set(clients.map((p) => p.employeeId)),
          ])
        ).map((p) => p.id),
      );
      clients = clients.filter((p) => recipients.has(p.employeeId));
    }
    await Promise.all(
      clients.map(async (p) => {
        if (p.ws.readyState !== WebSocket.OPEN) return;
        if (p.ws.bufferedAmount > 256 * 1024) {
          p.ws.close(1013);
          return;
        }
        try {
          const payload = await chatDelivery(await session(p), event);
          if (payload && p.ws.readyState === WebSocket.OPEN)
            p.ws.send(JSON.stringify(payload));
        } catch (error) {
          closeFor(p.ws, error);
        }
      }),
    );
  }
  function disconnect() {
    for (const peer of peers) peer.ws.close(1012);
  }
  async function listen() {
    const pg = new PgClient({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 5000,
      keepAlive: true,
    });
    database = pg;
    const lost = () => {
      if (database !== pg) return;
      database = undefined;
      listening = false;
      disconnect();
      void pg.end().catch(() => {});
      if (!stopped) retry = setTimeout(() => void listen(), 1000);
    };
    pg.on("error", lost);
    pg.on("end", lost);
    pg.on("notification", (n) => {
      if (n.channel !== chatChannel || !n.payload || !peers.size) return;
      try {
        const event = chatSignal.parse(JSON.parse(n.payload));
        if (pending >= 128) {
          disconnect();
          return;
        }
        const clients = [...peers];
        ++pending;
        tail = tail
          .then(() => dispatch(event, clients))
          .catch(disconnect)
          .finally(() => {
            --pending;
          });
      } catch {
        disconnect();
      }
    });
    try {
      await pg.connect();
      await pg.query("LISTEN ax_chat_events");
      if (database === pg) listening = true;
    } catch {
      lost();
    }
  }
  server.on("upgrade", async (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    function refuse(status: number, reason: string) {
      socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
    }
    if (
      request.url !== "/api/chat/live" ||
      request.headers.origin !== appOrigin()
    ) {
      refuse(403, "Forbidden");
      return;
    }
    if (!listening) {
      refuse(503, "Unavailable");
      return;
    }
    const headers = new Headers();
    for (const key of ["cookie", "authorization"] as const)
      if (request.headers[key]) headers.set(key, request.headers[key]);
    try {
      const a = await chatIdentity(await resolveRequestContext(headers));
      if (socket.destroyed) return;
      if (!listening || stopped) {
        refuse(503, "Unavailable");
        return;
      }
      sockets.handleUpgrade(request, socket, head, (ws) => {
        logger.info({ actorId: a.id }, "chat_ws_ready");
        const p: Peer = {
          ws,
          headers,
          actorId: a.id,
          employeeId: a.employeeId,
          alive: true,
        };
        peers.add(p);
        ws.on("close", () => peers.delete(p));
        ws.on("error", () => ws.terminate());
        ws.on("pong", () => {
          p.alive = true;
        });
        ws.on("message", () => ws.close(1008));
        ws.send(JSON.stringify({ type: "ready", employeeId: a.employeeId }));
      });
    } catch (error) {
      if (error instanceof ApiError && [401, 403].includes(error.status))
        refuse(error.status, "Unauthorized");
      else refuse(503, "Unavailable");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(3011, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", () => logger.error("chat_gateway_error"));
  await listen();
  const heartbeat = setInterval(() => {
    for (const p of peers) {
      if (!p.alive) {
        p.ws.terminate();
        continue;
      }
      if (p.ws.readyState !== WebSocket.OPEN) continue;
      p.alive = false;
      p.ws.ping();
      void session(p)
        .then(chatIdentity)
        .catch((e) => closeFor(p.ws, e));
    }
  }, 20000);
  return async () => {
    stopped = true;
    listening = false;
    clearInterval(heartbeat);
    clearTimeout(retry);
    for (const p of peers) p.ws.terminate();
    sockets.close();
    server.close();
    const pg = database;
    database = undefined;
    await pg?.end().catch(() => {});
    await tail;
  };
}
