import { createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { expect } from "vitest";
import { documentNumber } from "./document-number";
import { serializeRecord } from "./record-auth";
import upstreams from "./upstreams.json";

const ORIGIN = "http://portal:8080";
const baseUrl = process.env.API_BASE_URL ?? ORIGIN;
const direct = "http://api:8081";
const side = process.env.AX_RECORD_SIDE ?? "next";
const recordRoot = process.env.AX_RECORD_ROOT ?? "output/api-record";

function connectionString() {
  const url = new URL(process.env.DATABASE_URL ?? "");
  url.pathname = `/${process.env.API_DB ?? "ax_e2e"}`;
  return url.toString();
}

export const db = new Pool({ connectionString: connectionString(), max: 2 });

export type ApiResponse = {
  raw?: Buffer;
  status: number;
  body: unknown;
  headers: Record<string, string | string[]>;
  direct: boolean;
};

// ax-auth password::hash와 같은 형식: salt:key(소문자 hex), scrypt N=16384 r=16 p=1 64바이트,
// salt 입력은 hex 문자열 바이트, 비밀번호는 NFKC.
function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  const key = scryptSync(password.normalize("NFKC"), salt, 64, {
    N: 16384,
    r: 16,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  return `${salt}:${key.toString("hex")}`;
}

function fixturePassword() {
  const value = process.env.LOCAL_FIXTURE_PASSWORD;
  if (!value) throw new Error("LOCAL_FIXTURE_PASSWORD is required");
  return value;
}

// 로그인 레이트리밋(sign-in/username, sign-in/social: IP마다 60초 30회)을 파일 사이에서 나눠 쓴다.
// test:api는 한 컨테이너에서 파일을 하나씩 돌리므로(fileParallelism: false) 이 harness를 거친
// 모든 sign-in 시도 시각을 tmpdir의 파일 하나에 남긴다. 자기 로그인 수를 세는 auth.test.ts가
// 시작할 때 마지막 시도 뒤 61초를 기다려 빈 버킷에서 시작한다.
const signInLog = join(tmpdir(), "ax-api-sign-in.last");

export function lastRecordedSignIn() {
  try {
    return Number(readFileSync(signInLog, "utf8")) || 0;
  } catch {
    return 0;
  }
}

// 파일마다 이 프로세스의 첫 기록에서 비워, 이전 실행의 기록이 섞이지 않게 한다.
const started = new Set<string>();
const reviewTokens = new Map<string, string>();
const approvalNumbers = new Map<string, number>();

// 검토 토큰은 원문을 기록하지 않는다. 동일 초안의 동일 발급값만 같은 번호를 쓴다.
function recordReview(path: string, value: unknown, issued: boolean) {
  if (!value || typeof value !== "object" || !("reviewToken" in value))
    return value;
  const token = value.reviewToken;
  const valid = typeof token === "string" && /^[a-f0-9]{64}$/.test(token);
  if (issued) expect(valid, "검토 토큰 형식").toBe(true);
  const key =
    path.replace(/\/(review|submit)$/, "") + ":" + JSON.stringify(token);
  if (!reviewTokens.has(key))
    reviewTokens.set(
      key,
      `<${issued ? "issued" : valid ? "unissued" : "invalid"}#${reviewTokens.size + 1}>`,
    );
  return { ...value, reviewToken: reviewTokens.get(key) };
}

// bigserial 접수번호는 실행 간에 다르다. 문서별 DB 순번을 검증한 뒤 기록만 치환한다.
async function recordApproval(value: unknown): Promise<unknown> {
  if (!value || typeof value !== "object") return value;
  if ("rows" in value && Array.isArray(value.rows)) {
    const rows = [];
    for (const row of value.rows) rows.push(await recordApproval(row));
    return { ...value, rows };
  }
  if (!("receipt" in value) || !("id" in value) || typeof value.id !== "string")
    return value;
  const { rows } = await db.query(
    "select receipt from approval_requests where id=$1",
    [value.id],
  );
  expect(rows).toHaveLength(1);
  expect(value.receipt).toBe(
    documentNumber("approvalReceipt", rows[0].receipt),
  );
  if (!approvalNumbers.has(value.id))
    approvalNumbers.set(value.id, approvalNumbers.size + 1);
  return { ...value, receipt: `<approval#${approvalNumbers.get(value.id)}>` };
}
const orderNumbers = new Map<string, number>();

// 입고 행의 id는 입고 ID다. 주문과 연결해 발주번호를 검증한다.
async function recordOrderNumbers(
  value: unknown,
  receiptRows = false,
): Promise<unknown> {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const result = [];
    for (const row of value)
      result.push(await recordOrderNumbers(row, receiptRows));
    return result;
  }
  const record = { ...value } as Record<string, unknown>;
  for (const name of ["rows", "orders", "purchase"]) {
    if (record[name])
      record[name] = await recordOrderNumbers(record[name], receiptRows);
  }
  if (!("number" in record)) return record;
  const { rows } = await db.query(
    receiptRows
      ? "select o.id,o.number from purchase_orders o join purchase_receipts r on r.order_id=o.id where r.id=$1"
      : "select id,number from purchase_orders where id=$1",
    [record.id],
  );
  expect(rows).toHaveLength(1);
  const { id, number } = rows[0];
  expect(record.number).toBe(documentNumber("purchaseOrder", number));
  if (!orderNumbers.has(id)) orderNumbers.set(id, orderNumbers.size + 1);
  return { ...record, number: "<purchaseOrder#" + orderNumbers.get(id) + ">" };
}

const subcontractNumbers = new Map<string, number>();

// 외주 응답의 id는 발주 ID 또는 지급/입고 ID다. 발주 원장 순번과 확인한 뒤 같은 발주를 같은 번호로 기록한다.
async function subcontractToken(id: string, number: string) {
  const { rows } = await db.query(
    `select o.id,o.number from subcontract_orders o where o.id=$1
     union all select o.id,o.number from subcontract_orders o
     join subcontract_operations p on p.order_id=o.id where p.id=$1`,
    [id],
  );
  expect(rows).toHaveLength(1);
  expect(number).toBe(documentNumber("subcontract", rows[0].number));
  if (!subcontractNumbers.has(rows[0].id))
    subcontractNumbers.set(rows[0].id, subcontractNumbers.size + 1);
  return "<subcontract#" + subcontractNumbers.get(rows[0].id) + ">";
}

async function recordSubcontract(body: unknown, command: boolean) {
  if (command) {
    const doc = body as { id: string; number: string };
    return { ...doc, number: await subcontractToken(doc.id, doc.number) };
  }
  const ws = body as { orders: { id: string; number: string }[] };
  const orders = [];
  for (const row of ws.orders)
    orders.push({ ...row, number: await subcontractToken(row.id, row.number) });
  return { ...ws, orders };
}

const procurementNumbers = new Map<string, number>();

// 견적과 반품은 발급 번호를 원장과 확인한 뒤, 같은 문서의 반복 참조를 같은 번호로 기록한다.
async function recordProcurement(
  value: unknown,
  rfq: boolean,
): Promise<unknown> {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const rows = [];
    for (const row of value) rows.push(await recordProcurement(row, rfq));
    return rows;
  }
  const rec = { ...value } as Record<string, unknown>;
  for (const field of ["rows", "returns"])
    if (Array.isArray(rec[field]))
      rec[field] = await recordProcurement(rec[field], rfq);
  if (Array.isArray(rec.requests)) {
    const requests = [];
    for (const request of rec.requests)
      requests.push(await recordApproval(request));
    rec.requests = requests;
  }
  if ("number" in rec) {
    const { rows } = await db.query(
      rfq
        ? "select id,number,approval_id,order_id from purchase_rfqs where id=$1"
        : "select id,number from purchase_returns where id=$1",
      [rec.id],
    );
    expect(rows).toHaveLength(1);
    const row = rows[0];
    const kind = rfq ? "purchaseRfq" : "purchaseReturn";
    expect(rec.number).toBe(documentNumber(kind, row.number));
    const key = kind + ":" + row.id;
    if (!procurementNumbers.has(key))
      procurementNumbers.set(key, procurementNumbers.size + 1);
    rec.number = "<" + kind + "#" + procurementNumbers.get(key) + ">";
    if ("receipt" in rec)
      rec.receipt = (
        (await recordApproval({
          id: row.approval_id,
          receipt: rec.receipt,
        })) as { receipt: string }
      ).receipt;
    if ("orderNumber" in rec) {
      if (!row.order_id) expect(rec.orderNumber).toBeNull();
      else
        rec.orderNumber = (
          (await recordOrderNumbers({
            id: row.order_id,
            number: rec.orderNumber,
          })) as { number: string }
        ).number;
    }
    if (rec.order) rec.order = await recordOrderNumbers(rec.order);
  } else if ("orderNumber" in rec) {
    rec.orderNumber = (
      (await recordOrderNumbers(
        { id: rec.receiptId, number: rec.orderNumber },
        true,
      )) as { number: string }
    ).number;
  }
  return rec;
}

const journals = new Map<string, number>();

// 전표 순번은 롤백해도 증가한다. 전표와 원장의 번호를 각각 실제 전표와 대조한다.
async function recordFinance(value: unknown, ledger = false): Promise<unknown> {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const entries = [];
    for (const row of value) entries.push(await recordFinance(row, ledger));
    return entries;
  }
  const record = { ...value } as Record<string, unknown>;
  for (const key of [
    "journals",
    "ledger",
    "rows",
    "credits",
    "invoices",
    "assets",
    "disposal",
    "openingJournals",
    "detail",
    "draft",
    "settlement",
  ]) {
    if (record[key])
      record[key] = await recordFinance(
        record[key],
        key === "ledger" || ledger,
      );
  }
  const field =
    "journalNo" in record
      ? "journalNo"
      : "journalNumber" in record
        ? "journalNumber"
        : "number";
  if (!(field in record) || record[field] === null) return record;
  const ref =
    field === "journalNo"
      ? record.journalId
      : field === "journalNumber"
        ? record.ledgerId
        : record.id;
  const { rows } = await db.query(
    ledger || field === "journalNumber"
      ? "select j.id,j.sequence from finance_journals j join finance_ledger_entries l on l.journal_id=j.id where l.id=$1"
      : "select id,sequence from finance_journals where id=$1",
    [ref],
  );
  expect(rows).toHaveLength(1);
  const { id, sequence } = rows[0];
  expect(record[field]).toBe(documentNumber("journal", sequence));
  if (!journals.has(id)) journals.set(id, journals.size + 1);
  return { ...record, [field]: "<journal#" + journals.get(id) + ">" };
}
const salesKinds = {
  opportunity: "salesOpportunity",
  quotation: "salesQuotation",
  order: "salesOrder",
  delivery: "salesDelivery",
  invoice: "salesInvoice",
} as const;
const salesDocuments = new Map<string, number>();
const salesReturnDocs = new Map<string, number>();
const taxInvoiceDocs = new Map<string, number>();

// 세금계산서와 원청구 번호를 원장과 대조한 뒤 실행 순서 기준 자리표시로 바꾼다.
async function taxInvoiceToken(id: string, number: unknown) {
  const { rows } = await db.query(
    "select number from sales_tax_invoices where id=$1",
    [id],
  );
  expect(rows).toHaveLength(1);
  expect(number).toBe(documentNumber("taxInvoice", rows[0].number));
  if (!taxInvoiceDocs.has(id)) taxInvoiceDocs.set(id, taxInvoiceDocs.size + 1);
  return "<taxInvoice#" + taxInvoiceDocs.get(id) + ">";
}

async function salesInvoiceToken(id: string, number: unknown) {
  const { rows } = await db.query(
    "select number from sales_documents where id=$1 and kind='invoice'",
    [id],
  );
  expect(rows).toHaveLength(1);
  expect(number).toBe(documentNumber("salesInvoice", rows[0].number));
  if (!salesDocuments.has(id)) salesDocuments.set(id, salesDocuments.size + 1);
  return "<invoice#" + salesDocuments.get(id) + ">";
}

async function recordTaxInvoiceNumbers(body: unknown, command: boolean) {
  if (command) {
    const doc = body as { id: string; number: string };
    return { ...doc, number: await taxInvoiceToken(doc.id, doc.number) };
  }
  const ws = body as {
    invoices: { invoiceId: string; invoiceNumber: string }[];
    taxInvoices: {
      id: string;
      number: string;
      originalId: string | null;
      originalNumber: string | null;
    }[];
  };
  const invoices = [];
  for (const row of ws.invoices)
    invoices.push({
      ...row,
      invoiceNumber: await salesInvoiceToken(row.invoiceId, row.invoiceNumber),
    });
  const taxInvoices = [];
  for (const row of ws.taxInvoices)
    taxInvoices.push({
      ...row,
      number: await taxInvoiceToken(row.id, row.number),
      originalNumber:
        row.originalId === null
          ? row.originalNumber
          : await taxInvoiceToken(row.originalId, row.originalNumber),
    });
  return { ...ws, invoices, taxInvoices };
}
function recordFile() {
  const testPath = expect.getState().testPath ?? "unknown.test.ts";
  mkdirSync(`${recordRoot}/${side}`, { recursive: true });
  const file = `${recordRoot}/${side}/${basename(testPath).replace(/\.test\.ts$/, "")}.jsonl`;
  if (!started.has(file)) {
    started.add(file);
    writeFileSync(file, "");
  }
  return file;
}

function parseBody(contentType: string, raw: Buffer): unknown {
  if (raw.length === 0) return null;
  if (contentType.includes("json")) return JSON.parse(raw.toString("utf8"));
  if (contentType.startsWith("text/")) return raw.toString("utf8");
  return {
    bytes: raw.length,
    sha256: createHash("sha256").update(raw).digest("hex"),
  };
}

function send(
  base: string,
  method: string,
  path: string,
  payload: string | Buffer | undefined,
  headers: Record<string, string>,
): Promise<ApiResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(new URL(path, base), { method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const out: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(res.headers))
          if (value !== undefined) out[name] = value;
        try {
          const contentType = String(out["content-type"] ?? "");
          const raw = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: out,
            body: parseBody(contentType, raw),
            ...(contentType.startsWith(
              "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
              ? { raw }
              : {}),
            direct: base !== baseUrl,
          });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

// JSON.stringify 없이 그대로 보내는 본문(깨진 JSON, BOM, multipart 시험용). 기록에는 { raw } 로 남긴다.
// Buffer 본문은 바이트 수와 sha256만 남긴다.
export class RawBody {
  constructor(readonly text: string | Buffer) {}
}

export class Client {
  get direct() {
    return this.base === direct;
  }

  constructor(
    private readonly base: string,
    readonly jar: Map<string, string> = new Map(),
  ) {}

  async request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    // 참이면 이 응답을 기록에 남기지 않는다(다시 보낼 429 로그인 응답).
    unrecorded: (res: ApiResponse) => boolean = () => false,
  ): Promise<ApiResponse> {
    const raw = body instanceof RawBody;
    const payload =
      body instanceof RawBody
        ? body.text
        : body === undefined
          ? undefined
          : JSON.stringify(body);
    const sent: Record<string, string> = {
      host: new URL(ORIGIN).host,
      origin: ORIGIN,
      ...headers,
    };
    if (payload !== undefined) {
      sent["content-type"] ??= "application/json";
      sent["content-length"] = String(Buffer.byteLength(payload));
    }
    if (this.jar.size)
      sent.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
    if (path.startsWith("/api/auth/sign-in/"))
      writeFileSync(signInLog, String(Date.now()));
    const res = await send(this.base, method, path, payload, sent);
    for (const line of [res.headers["set-cookie"] ?? []].flat()) {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      const name = pair.slice(0, at).trim();
      const value = pair.slice(at + 1).trim();
      if (value === "" || /Max-Age=0/i.test(line)) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    if (!unrecorded(res))
      await this.record(method, path, payload, raw, sent, res);
    return res;
  }

  private async record(
    method: string,
    path: string,
    payload: string | Buffer | undefined,
    raw: boolean,
    sent: Record<string, string>,
    res: ApiResponse,
  ) {
    const {
      token,
      access_token: accessToken,
      session,
    } = (res.body ?? {}) as Record<string, unknown>;
    const sessionToken = (session as { token?: unknown } | null | undefined)
      ?.token;
    const issued = [token, accessToken, sessionToken].filter(
      (v): v is string => typeof v === "string",
    );
    // 세션 토큰은 그 실행의 DB session.token과 같은지 api-diff가 확인한다.
    const sessionTokenInDb = issued.length
      ? (
          await db.query("select 1 from session where token = any($1)", [
            issued,
          ])
        ).rowCount === issued.length
      : undefined;
    const requestHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(sent))
      if (!["cookie", "host", "origin", "content-length"].includes(name))
        requestHeaders[name] = value;
    const pathname = path.split("?")[0];
    const form =
      /^\/api\/(?:purchase-)?requests\/[^/]+\/(?:review|submit)$/.test(
        pathname,
      );
    let requestBody =
      payload === undefined
        ? null
        : raw
          ? {
              raw:
                typeof payload === "string" && !form
                  ? payload
                  : {
                      bytes: Buffer.byteLength(payload),
                      sha256: createHash("sha256")
                        .update(payload)
                        .digest("hex"),
                    },
            }
          : JSON.parse(payload.toString());
    let body = res.body;
    if (form) {
      requestBody = recordReview(pathname, requestBody, false);
      if (res.status === 200 && pathname.endsWith("/review")) {
        expect(body).toHaveProperty("reviewToken");
        body = recordReview(pathname, body, true);
      }
    }
    const approval = /^\/api\/approvals(?:\/|$)/.test(pathname);
    const orders = /^\/api\/purchase-requests\/[^/]+\/orders$/.test(pathname);
    const receipts = pathname === "/api/purchase-receipts";
    if (
      res.status === 200 &&
      (pathname.startsWith("/api/purchase-rfqs") ||
        pathname === "/api/purchase-returns")
    )
      body = await recordProcurement(
        body,
        pathname !== "/api/purchase-returns",
      );
    if (res.status === 200) {
      if (form || approval || orders || pathname === "/api/purchase-orders")
        body = await recordApproval(body);
      if (
        orders ||
        receipts ||
        (approval && method === "GET" && pathname !== "/api/approvals")
      )
        body = await recordOrderNumbers(body, receipts);
    }
    if (
      res.status === 200 &&
      /^\/api\/(finance(?:\/|$)|assets$|manufacturing\/valuation$|severance$)/.test(
        pathname,
      )
    )
      body = await recordFinance(body, pathname === "/api/finance/bank/match");
    if (
      res.status === 200 &&
      pathname === "/api/sales" &&
      (requestBody?.action === "opportunity.update" ||
        Object.hasOwn(salesKinds, requestBody?.action))
    ) {
      const doc = body as { id: string; number: string };
      const kind: keyof typeof salesKinds =
        requestBody.action === "opportunity.update"
          ? "opportunity"
          : requestBody.action;
      const { rows } = await db.query(
        "select number from sales_documents where id=$1 and kind=$2",
        [doc.id, kind],
      );
      expect(rows).toHaveLength(1);
      expect(doc.number).toBe(documentNumber(salesKinds[kind], rows[0].number));
      if (!salesDocuments.has(doc.id))
        salesDocuments.set(doc.id, salesDocuments.size + 1);
      body = {
        ...doc,
        number: "<" + kind + "#" + salesDocuments.get(doc.id) + ">",
      };
    } else if (
      res.status === 200 &&
      pathname === "/api/sales" &&
      requestBody?.action === "return"
    ) {
      const doc = body as { id: string; number: string };
      const { rows } = await db.query(
        "select number from sales_returns where id=$1",
        [doc.id],
      );
      expect(rows).toHaveLength(1);
      expect(doc.number).toBe(documentNumber("salesReturn", rows[0].number));
      if (!salesReturnDocs.has(doc.id))
        salesReturnDocs.set(doc.id, salesReturnDocs.size + 1);
      body = {
        ...doc,
        number: "<return#" + salesReturnDocs.get(doc.id) + ">",
      };
    } else if (res.status === 200 && pathname === "/api/sales/tax-invoices")
      body = await recordTaxInvoiceNumbers(body, method === "POST");
    else if (res.status === 200 && pathname === "/api/subcontract")
      body = await recordSubcontract(body, method === "POST");
    appendFileSync(
      recordFile(),
      serializeRecord({
        method,
        path,
        requestHeaders,
        requestBody,
        status: res.status,
        headers: res.headers,
        body,
        direct: res.direct,
        sessionTokenInDb,
      }) + "\n",
    );
  }
}

// "^"로 시작하는 키는 경로 전체에 맞추는 정규식이다(Caddy path_regexp, Task 3.4).
function matchRoute(path: string) {
  const pathname = path.split("?")[0] ?? path;
  const found = Object.entries(upstreams.routes).find(([prefix]) =>
    prefix.startsWith("^")
      ? new RegExp(prefix).test(pathname)
      : pathname === prefix || pathname.startsWith(prefix + "/"),
  );
  return found?.[1] ?? upstreams.default;
}

// Caddy를 거친 응답만 검사한다. api.via 직접 호출은 Caddy 헤더가 없다.
export function expectUpstream(res: ApiResponse, path: string) {
  if (res.direct) return;
  const expected = matchRoute(path);
  expect(res.headers["x-ax-upstream"], `upstream of ${path}`).toBe(
    expected === "none" ? undefined : expected,
  );
}

const SIGN_IN_RETRIES = 2;

// 로그인한다. 429면 x-retry-after 초 + 1초를 기다려 두 번까지 다시 보낸다. 다시 보낼 429 응답은 기록하지 않는다.
export async function signIn(
  client: Client,
  username: string,
  opts: { rememberMe?: boolean } = {},
) {
  for (let attempt = 0; ; attempt++) {
    const last = attempt === SIGN_IN_RETRIES;
    const res = await client.request(
      "POST",
      "/api/auth/sign-in/username",
      { username, password: fixturePassword(), ...opts },
      {},
      (r) => !last && r.status === 429,
    );
    if (res.status === 200) return client;
    if (res.status !== 429 || last)
      throw new Error(`sign-in ${username} failed: ${res.status}`);
    const seconds = Number(res.headers["x-retry-after"]);
    await delay(((Number.isFinite(seconds) ? seconds : 60) + 1) * 1000);
  }
}

const created: string[] = [];

export const api = {
  anonymous: () => new Client(baseUrl),

  as(username: string, opts: { rememberMe?: boolean } = {}) {
    return signIn(new Client(baseUrl), username, opts);
  },

  async createUser(input: {
    username: string;
    role: string;
    orgId: string;
    dataScope: string;
    employeeId?: string;
  }) {
    const id = `api-test-${randomUUID()}`;
    const hash = hashPassword(fixturePassword());
    await db.query(
      `insert into "user" (id, name, email, email_verified, username, display_username)
       values ($1, $2, $3, false, $2, $2)`,
      [id, input.username, `${input.username}@password.example.invalid`],
    );
    await db.query(
      `insert into account (id, account_id, provider_id, user_id, password, updated_at)
       values ($1, $2, 'credential', $2, $3, now())`,
      [`${id}-credential`, id, hash],
    );
    await db.query(
      `insert into app_users (issuer, subject, employee_id, org_id, role_code, data_scope)
       values ('local-password', $1, $2, $3, $4, $5)`,
      [
        input.username,
        input.employeeId ?? null,
        input.orgId,
        input.role,
        input.dataScope,
      ],
    );
    created.push(id);
    return this.as(input.username);
  },

  // createUser가 만든 계정만 지운다. app_users는 subject(아이디)로 찾는다.
  async cleanup() {
    for (const id of created.splice(0)) {
      const { rows } = await db.query(
        `select username from "user" where id = $1`,
        [id],
      );
      await db.query(
        `delete from app_users where issuer = 'local-password' and subject = $1`,
        [rows[0]?.username],
      );
      await db.query(`delete from "user" where id = $1`, [id]);
    }
  },

  // from의 쿠키를 그대로 가지고 rust(api:8081)로 직접 또는 caddy(포털)를 거쳐 보낸다.
  via(target: "caddy" | "rust", from?: Client) {
    return new Client(target === "rust" ? direct : baseUrl, from?.jar);
  },
};
