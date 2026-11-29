// Local acceptance fixture: count requests and interrupt only the test WebSocket.
import http from "node:http";
import readline from "node:readline";

let paused = false;
let upgrades = 0;
let queries = 0;
const links = new Set();
const upstream = (req) => ({
  host: "127.0.0.1",
  port: 3198,
  method: req.method,
  path: req.url,
  headers: req.headers,
});
const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost:3197");
  if (
    req.method === "GET" &&
    url.pathname === "/api/chat" &&
    ["rooms", "room"].includes(url.searchParams.get("view"))
  )
    queries++;
  const proxy = http.request(upstream(req), (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  proxy.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.pipe(proxy);
});
server.on("upgrade", (req, client, head) => {
  client.on("error", () => client.destroy());
  if (paused || req.url !== "/api/chat/live") {
    client.end("HTTP/1.1 503 Unavailable\r\nConnection: close\r\n\r\n");
    return;
  }
  const proxy = http.request(upstream(req));
  proxy.on("error", () => client.destroy());
  proxy.on("response", (r) => {
    client.end(`HTTP/1.1 ${r.statusCode} Refused\r\nConnection: close\r\n\r\n`);
    r.resume();
  });
  proxy.on("upgrade", (res, server, extra) => {
    const headers = ["HTTP/1.1 101 Switching Protocols"];
    for (let i = 0; i < res.rawHeaders.length; i += 2)
      headers.push(res.rawHeaders[i] + ": " + res.rawHeaders[i + 1]);
    client.write(headers.join("\r\n") + "\r\n\r\n");
    if (head.length) server.write(head);
    if (extra.length) client.write(extra);
    upgrades++;
    const close = () => {
      links.delete(close);
      client.destroy();
      server.destroy();
    };
    links.add(close);
    server.on("error", close);
    server.on("close", close);
    client.on("close", close);
    client.pipe(server).pipe(client);
  });
  proxy.end();
});
const status = () =>
  console.log(
    JSON.stringify({ paused, upgrades, queries, connections: links.size }),
  );
server.listen(3197, "127.0.0.1", status);
const control = readline.createInterface({ input: process.stdin });
control.on("line", (line) => {
  if (line === "pause") {
    paused = true;
    for (const close of links) close();
  }
  if (line === "resume") paused = false;
  status();
});
control.on("close", () => {
  for (const close of links) close();
  server.close();
});
