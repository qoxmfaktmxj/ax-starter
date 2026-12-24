import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { exportRequest } from "../../packages/contracts/exports";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
} from "./harness";
import upstreams from "./upstreams.json";

// 사원 명부 출력(POST /api/exports, GET /api/exports/[id], GET /api/exports/[id]/content).
// tests/integration/exports.test.ts 중 Worker 실행 없이 HTTP로 볼 수 있는 부분(검증 422, 권한 403, 같은 요청 ID 재전송,
// 다른 내용 409, 다른 actor 404, 접수 202, 상태 응답, 완료 전 내려받기 403)을 옮긴다. 출력물 생성과 재실행은
// crates/worker 시험이 맡는다. 접수 제한(429 EXPORT_LIMIT)은 Rust에만 있어 /api/exports가 rust일 때만 본다.
// Worker가 가져가지 않도록 결과를 고정할 작업은 끝난 상태(FAILED attempts 4, DENIED)나 먼 미래의 재시도로 직접 넣는다.
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 출력 경로만 같은 쿠키로 api:8081에 직접 보낸다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const routes: Record<string, string> = upstreams.routes;
const onRust = (path: string) => (routes[path] ?? upstreams.default) === "rust";
const PATH = "/api/exports";
const ORG_A = "11111111-1111-4111-8111-111111111111";
const EMP = "00000000-0000-4000-8000-000000000003"; // ORG_A
const OTHER_ORG_EMP = "00000000-0000-4000-8000-000000000013"; // ORG_B
const USERS = {
  admin: "api-exports-admin",
  manager: "api-exports-manager",
  limit: "api-exports-limit",
};

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const accepted = z.object({ jobId: z.uuid(), status: z.string() }).strict();
const job = z
  .object({
    id: z.uuid(),
    status: z.string(),
    format: z.enum(["xlsx", "pdf"]),
    snapshotAt: z.iso.datetime().nullable(),
    errorCode: z.string().nullable(),
  })
  .strict();

type Account = { client: Client; actorId: string; authzVersion: number };
const accounts = {} as Record<keyof typeof USERS, Account>;
let requester: Client;

async function call(
  c: Client,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiResponse> {
  const res = await (rust ? api.via("rust", c) : c).request(
    method,
    path,
    body,
    headers,
  );
  expectUpstream(res, path);
  return res;
}
const post = (c: Client, body: unknown, headers?: Record<string, string>) =>
  call(c, "POST", PATH, body, headers);
const status = (c: Client, id: string) => call(c, "GET", `${PATH}/${id}`);
const content = (c: Client, id: string) =>
  call(c, "GET", `${PATH}/${id}/content`);

function expectProblem(
  res: ApiResponse,
  statusCode: number,
  code: string,
  message: string,
) {
  expect({ status: res.status, body: res.body }).toMatchObject({
    status: statusCode,
    body: { code, message },
  });
  problem.parse(res.body);
}

// service.ts requestExport의 payloadHash.
function payloadHash(body: unknown) {
  const parsed = exportRequest.parse(body);
  return createHash("sha256")
    .update(
      JSON.stringify({
        format: parsed.format,
        query: parsed.query,
        selectedIds: parsed.selectedIds,
      }),
    )
    .digest("hex");
}

async function account(username: string, role: string, dataScope: string) {
  const existing = await db.query(
    `select username from "user" where username=$1
     union all select subject from app_users where issuer='local-password' and subject=$1`,
    [username],
  );
  expect(existing.rows, "이미 사용 중인 출력 시험 계정").toEqual([]);
  const client = await api.createUser({
    username,
    role,
    orgId: ORG_A,
    dataScope,
  });
  const { rows } = await db.query(
    "select id, authz_version from app_users where issuer='local-password' and subject=$1",
    [username],
  );
  return {
    client,
    actorId: rows[0].id as string,
    authzVersion: rows[0].authz_version as number,
  };
}

type JobRow = {
  body: { requestId: string; format: string; selectedIds: string[] };
  status: string;
  attempts?: number;
  authzVersion?: number;
  snapshotAt?: string;
  errorCode?: string;
  artifactId?: string;
  subjectIds?: string[];
  nextRunAt?: string;
  leaseUntil?: string;
};

// Worker가 가져가지 않는 출력 작업 행을 직접 넣는다.
async function insertJob(owner: Account, row: JobRow) {
  const parsed = exportRequest.parse(row.body);
  const { rows } = await db.query(
    `insert into export_jobs (actor_id, idempotency_key, payload_hash, format, request, status, attempts,
       authz_version, snapshot_at, error_code, artifact_id, subject_ids, next_run_at, lease_until, dispatched_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now()) returning id`,
    [
      owner.actorId,
      parsed.requestId,
      payloadHash(row.body),
      parsed.format,
      JSON.stringify(parsed),
      row.status,
      row.attempts ?? 4,
      row.authzVersion ?? owner.authzVersion,
      row.snapshotAt ?? null,
      row.errorCode ?? null,
      row.artifactId ?? null,
      row.subjectIds ? JSON.stringify(row.subjectIds) : null,
      row.nextRunAt ?? null,
      row.leaseUntil ?? null,
    ],
  );
  return rows[0].id as string;
}

async function insertArtifact(jobId: string) {
  const id = randomUUID();
  await db.query(
    `insert into file_objects (id, owner_kind, owner_id, original_name, size, content_type, sha256, backend_id,
       object_key, state, scan_status)
     values ($1, 'EXPORT', $2, 'employee-list.xlsx', 10,
       'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', $3, 'fs', $4, 'AVAILABLE', 'CLEAN')`,
    [id, jobId, "0".repeat(64), `2026/01/${id}`],
  );
  return id;
}

const selected = (ids = [EMP], format = "xlsx") => ({
  requestId: randomUUID(),
  format,
  selectedIds: ids,
});

async function cleanup() {
  const ids = Object.values(accounts).map((a) => a.actorId);
  const { rows } = await db.query(
    "select id from export_jobs where actor_id = any($1::uuid[])",
    [ids],
  );
  const jobs = rows.map((r) => r.id as string);
  // 시험 중 Worker가 접수 작업을 처리했으면 스냅샷 행이 있다. 작업 행을 먼저 잠가
  // 처리 중인 Worker의 커밋을 기다리고, 그 뒤의 스냅샷 행 추가는 이 잠금 뒤로 미룬다.
  const client = await db.connect();
  try {
    await client.query("begin");
    await client.query(
      "select id from export_jobs where id = any($1::uuid[]) for update",
      [jobs],
    );
    await client.query(
      "delete from export_job_items where job_id = any($1::uuid[])",
      [jobs],
    );
    await client.query("delete from export_jobs where id = any($1::uuid[])", [
      jobs,
    ]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
  await db.query(
    "delete from file_objects where owner_kind = 'EXPORT' and owner_id = any($1::uuid[])",
    [jobs],
  );
}

beforeAll(async () => {
  accounts.admin = await account(USERS.admin, "HR_ADMIN", "ALL");
  accounts.manager = await account(USERS.manager, "ORG_MANAGER", "ORG");
  accounts.limit = await account(USERS.limit, "HR_ADMIN", "ALL");
  requester = await api.as("purchase-user");
});

afterAll(async () => {
  await cleanup();
  await api.cleanup();
});

describe("exports", () => {
  it("익명은 401, 다른 출처는 인증보다 먼저 403, JSON이 아니면 422다", async () => {
    const anonymous = api.anonymous();
    expectProblem(
      await post(anonymous, selected()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    expectProblem(
      await post(anonymous, selected(), { origin: "https://evil.example" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await post(accounts.admin.client, selected(), {
        "content-type": "text/plain",
      }),
      422,
      "VALIDATION",
      "JSON 요청이 필요합니다",
    );
    expectProblem(
      await status(anonymous, randomUUID()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
  });

  it("계약 오류는 Zod와 같은 422 details, issues다", async () => {
    const requestId = randomUUID();
    const bodies = [
      null,
      {},
      { requestId, format: "xlsx" },
      { requestId, format: "xlsx", query: {}, selectedIds: [EMP] },
      { requestId, format: "csv", selectedIds: [] },
      { requestId, format: "xlsx", selectedIds: ["x", 1] },
      { requestId, format: "xlsx", query: { offset: -1 }, extra: 1 },
    ];
    for (const body of bodies) {
      const res = await post(accounts.admin.client, body);
      const error = exportRequest.safeParse(body).error!;
      expect(res.status, JSON.stringify(body)).toBe(422);
      expect(res.body).toMatchObject({
        code: "VALIDATION",
        message: "입력값을 확인하세요",
        details: error.flatten(),
        issues: error.issues.map((i) => ({ path: i.path, message: i.message })),
      });
    }
  });

  it("출력 권한이 없으면 403이다", async () => {
    expectProblem(
      await post(requester, selected()),
      403,
      "FORBIDDEN",
      "출력 권한이 없습니다",
    );
  });

  it("접수는 202 PENDING이고 요청, 해시, 감사를 남긴다", async () => {
    const body = {
      requestId: randomUUID(),
      format: "pdf",
      query: { filters: { name: "가상" }, limit: 20 },
    };
    const res = await post(accounts.admin.client, body);
    expect(res.status).toBe(202);
    const created = accepted.parse(res.body);
    expect(created.status).toBe("PENDING");
    const { rows } = await db.query(
      `select idempotency_key, payload_hash, format, request, authz_version,
              owner = (select owner from export_switch limit 1) as default_owner
         from export_jobs where id = $1 and actor_id = $2`,
      [created.jobId, accounts.admin.actorId],
    );
    expect(rows).toEqual([
      {
        idempotency_key: body.requestId,
        payload_hash: payloadHash(body),
        format: "pdf",
        request: exportRequest.parse(body),
        authz_version: accounts.admin.authzVersion,
        default_owner: true,
      },
    ]);
    const audits = await db.query(
      "select outcome from audit_events where actor_id = $1 and action = 'export.request'",
      [accounts.admin.actorId],
    );
    expect(audits.rows).toEqual([{ outcome: "SUCCESS" }]);
    job.parse((await status(accounts.admin.client, created.jobId)).body);
  });

  it("같은 요청 ID는 저장된 결과, 다른 내용은 409, 권한 버전이 바뀌면 403이다", async () => {
    const body = selected([EMP], "pdf");
    const id = await insertJob(accounts.admin, { body, status: "FAILED" });
    const again = await post(accounts.admin.client, body);
    expect({ status: again.status, body: again.body }).toEqual({
      status: 202,
      body: { jobId: id, status: "FAILED" },
    });
    expectProblem(
      await post(accounts.admin.client, { ...body, format: "xlsx" }),
      409,
      "IDEMPOTENCY_KEY_REUSED",
      "같은 요청 ID에 다른 내용이 있습니다",
    );
    const stale = selected();
    await insertJob(accounts.admin, {
      body: stale,
      status: "DENIED",
      authzVersion: accounts.admin.authzVersion + 100,
    });
    expectProblem(
      await post(accounts.admin.client, stale),
      403,
      "FORBIDDEN",
      "권한이 변경되었습니다",
    );
  });

  it("상태는 요청한 actor만 보고 시각은 밀리초 ISO 문자열이다", async () => {
    const id = await insertJob(accounts.admin, {
      body: selected([EMP], "pdf"),
      status: "FAILED",
      snapshotAt: "2026-01-02T03:04:05.678901Z",
      errorCode: "RENDER_FAILED",
    });
    const res = await status(accounts.admin.client, id);
    expect({ status: res.status, body: res.body }).toEqual({
      status: 200,
      body: {
        id,
        status: "FAILED",
        format: "pdf",
        snapshotAt: "2026-01-02T03:04:05.678Z",
        errorCode: "RENDER_FAILED",
      },
    });
    expectProblem(
      await status(accounts.manager.client, id),
      404,
      "NOT_FOUND",
      "출력 작업을 찾을 수 없습니다",
    );
    expectProblem(
      await content(accounts.manager.client, id),
      404,
      "NOT_FOUND",
      "출력 작업을 찾을 수 없습니다",
    );
    expectProblem(
      await status(accounts.admin.client, randomUUID()),
      404,
      "NOT_FOUND",
      "출력 작업을 찾을 수 없습니다",
    );
  });

  it("완료 전, 권한 변경, 대상 범위 변경, 출력물 상태 이상은 내려받기 403이다", async () => {
    const failed = await insertJob(accounts.admin, {
      body: selected(),
      status: "FAILED",
    });
    expectProblem(
      await content(accounts.admin.client, failed),
      403,
      "FORBIDDEN",
      "아직 받을 수 없는 출력물입니다",
    );
    const noArtifact = await insertJob(accounts.admin, {
      body: selected(),
      status: "SUCCEEDED",
    });
    expectProblem(
      await content(accounts.admin.client, noArtifact),
      403,
      "FORBIDDEN",
      "아직 받을 수 없는 출력물입니다",
    );

    // 끝난 작업과 내려받을 수 있는 출력물 행. 파일 본문은 없으므로 판정이 저장소를 열기 전에 막혀야 한다.
    const finished = async (owner: Account, row: Partial<JobRow>) => {
      const jobId = await insertJob(owner, {
        body: selected(),
        status: "SUCCEEDED",
        ...row,
      });
      const artifactId = await insertArtifact(jobId);
      await db.query("update export_jobs set artifact_id = $2 where id = $1", [
        jobId,
        artifactId,
      ]);
      return { jobId, artifactId };
    };
    const stale = await finished(accounts.admin, {
      authzVersion: accounts.admin.authzVersion + 100,
      subjectIds: [EMP],
    });
    expectProblem(
      await content(accounts.admin.client, stale.jobId),
      403,
      "FORBIDDEN",
      "권한이 변경되었습니다. 다시 생성하세요",
    );
    const moved = await finished(accounts.manager, {
      subjectIds: [EMP, OTHER_ORG_EMP],
    });
    expectProblem(
      await content(accounts.manager.client, moved.jobId),
      403,
      "FORBIDDEN",
      "대상 범위가 변경되었습니다. 다시 생성하세요",
    );
    const pending = await finished(accounts.manager, { subjectIds: [EMP] });
    await db.query("update file_objects set state = 'PENDING' where id = $1", [
      pending.artifactId,
    ]);
    expectProblem(
      await content(accounts.manager.client, pending.jobId),
      403,
      "FORBIDDEN",
      "출력물을 다시 생성하세요",
    );
    const missing = await finished(accounts.manager, {});
    const mismatched = await insertJob(accounts.manager, {
      body: selected(),
      status: "SUCCEEDED",
      subjectIds: [EMP],
      artifactId: stale.artifactId,
    });
    const invalid = await finished(accounts.manager, { subjectIds: [EMP] });
    await db.query(
      `update file_objects set scan_status = 'WAIVED', waiver_by = 'system:local-fixture-policy',
         waiver_reason = 'LOCAL_SYNTHETIC_FIXTURE', waiver_expires_at = now() + interval '1 day'
       where id = $1`,
      [invalid.artifactId],
    );
    for (const id of [missing.jobId, mismatched, invalid.jobId]) {
      expectProblem(
        await content(accounts.manager.client, id),
        403,
        "FORBIDDEN",
        "출력물을 다시 생성하세요",
      );
    }
    await db.query(
      "update file_objects set scan_status = 'CLEAN', deleted_at = now() where id = $1",
      [invalid.artifactId],
    );
    expectProblem(
      await content(accounts.manager.client, invalid.jobId),
      403,
      "FORBIDDEN",
      "출력물을 다시 생성하세요",
    );
    const { rows } = await db.query(
      "select count(*)::int as n from audit_events where actor_id = any($1::uuid[]) and action = 'export.download'",
      [[accounts.admin.actorId, accounts.manager.actorId]],
    );
    expect(rows).toEqual([{ n: 0 }]);
  });

  it.skipIf(!onRust(PATH))(
    "진행 중, 재시도 대기 출력이 3건이면 새 요청은 429, 재전송은 저장된 결과다",
    async () => {
      const owner = accounts.limit;
      const later = new Date(Date.now() + 86_400_000).toISOString();
      // 세지 않는 행: 끝난 FAILED(attempts 4), DENIED, SUCCEEDED.
      await insertJob(owner, { body: selected(), status: "FAILED" });
      await insertJob(owner, { body: selected(), status: "DENIED" });
      await insertJob(owner, { body: selected(), status: "SUCCEEDED" });
      // 세는 행: RUNNING, 재시도 대기 FAILED(attempts < 4) 2건.
      await insertJob(owner, {
        body: selected(),
        status: "RUNNING",
        attempts: 1,
        leaseUntil: later,
      });
      const retry = selected();
      const retryId = await insertJob(owner, {
        body: retry,
        status: "FAILED",
        attempts: 1,
        nextRunAt: later,
        errorCode: "GENERATION_FAILED",
      });
      const last = await insertJob(owner, {
        body: selected(),
        status: "FAILED",
        attempts: 3,
        nextRunAt: later,
      });
      expectProblem(
        await post(owner.client, selected()),
        429,
        "EXPORT_LIMIT",
        "진행 중인 출력이 많습니다. 잠시 뒤 다시 시도하세요.",
      );
      const again = await post(owner.client, retry);
      expect({ status: again.status, body: again.body }).toEqual({
        status: 202,
        body: { jobId: retryId, status: "FAILED" },
      });
      // 접수 응답은 저장 상태를 유지하고 진행 조회는 자동 재시도가 끝날 때까지 계속한다.
      const pending = job.parse((await status(owner.client, retryId)).body);
      expect(pending).toMatchObject({
        status: "PENDING",
        errorCode: null,
      });
      await db.query("update export_jobs set attempts = 4 where id = $1", [
        last,
      ]);
      expect(job.parse((await status(owner.client, last)).body).status).toBe(
        "FAILED",
      );
      const res = await post(owner.client, selected());
      expect(res.status).toBe(202);
      expect(accepted.parse(res.body).status).toBe("PENDING");
    },
  );
});
