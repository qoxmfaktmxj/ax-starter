import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { PgBoss } from "pg-boss";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// scripts/export-reconcile.mjs 시험(Task 9.1 Step 3). 스크립트는 DB 전체의 export_jobs를 대사하므로
// 다른 시험 행을 건드리지 않게 DATABASE_URL의 서버에 전용 DB 2개를 만들어 쓴다.
//   - 기본 DB: migrate + boss-init. 큐 행은 설치된 pg-boss의 send/fetch/fail로 만든다.
//   - 빈 DB: migrate만 적용(Rust Worker 단독 구성처럼 pgboss 스키마 없음).
// 재시도 대기(start_after)는 다음 fetch 직전에만 지금으로 당긴다. 그 밖의 state, retry_count,
// start_after 값은 pg-boss가 기록한 값이다.
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const QUEUE = "employee-export";
const suffix = randomBytes(4).toString("hex");
const dbName = `ax_reconcile_t${suffix}`;
const emptyDbName = `${dbName}_empty`;
const serverUrl = new URL(process.env.DATABASE_URL ?? "");
const urlFor = (name: string) => {
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  return url.toString();
};
const testUrl = urlFor(dbName);
const emptyUrl = urlFor(emptyDbName);

let admin: Pool;
let pool: Pool;
let emptyPool: Pool;
let boss: PgBoss;
let fileRoot: string;
let outDir: string;
let actorId: string;

type JobRow = {
  id: string;
  status: string;
  attempts: number;
  next_run_at: Date | null;
  dispatched_at: Date | null;
  error_code: string | null;
  owner: string;
  lease_until: Date | null;
  lease_token: string | null;
  artifact_id: string | null;
  artifact_reserved_id: string | null;
  artifact_object_key: string | null;
};
type QueueRow = {
  id: string;
  state: string;
  retry_count: number;
  retry_limit: number;
  retry_delay: number;
  retry_backoff: boolean;
  singleton_key: string | null;
  started_on: Date | null;
  start_after: Date;
  output: Record<string, unknown> | null;
};

function tsx(script: string, url: string) {
  const result = spawnSync(process.execPath, ["--import", "tsx", script], {
    cwd: repoRoot,
    env: { ...process.env, DATABASE_URL: url },
    encoding: "utf8",
  });
  if (result.status !== 0)
    throw new Error(`${script} 실패: ${result.stderr}${result.stdout}`);
}

function reconcile(
  mode: "--takeover" | "--rollback",
  options: { url?: string; env?: Record<string, string> } = {},
) {
  const output = join(outDir, "export-reconcile.json");
  const result = spawnSync(
    process.execPath,
    ["scripts/export-reconcile.mjs", mode, "--output", output],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        DATABASE_URL: options.url ?? testUrl,
        FILE_ROOT: fileRoot,
        ...options.env,
      },
      encoding: "utf8",
    },
  );
  return { status: result.status, stderr: result.stderr, output };
}

function mustReconcile(mode: "--takeover" | "--rollback") {
  const result = reconcile(mode);
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
}

async function insertJob(
  values: {
    status?: string;
    dispatched?: boolean;
    attempts?: number;
    artifactId?: string;
    errorCode?: string;
  } = {},
  target: Pool = pool,
  actor: string = actorId,
): Promise<string> {
  const id = randomUUID();
  await target.query(
    `INSERT INTO export_jobs (id, actor_id, idempotency_key, payload_hash, format, request, status,
        dispatched_at, authz_version, attempts, artifact_id, error_code)
     VALUES ($1, $2, $3, $4, 'xlsx', '{}'::jsonb, $5, $6, 1, $7, $8, $9)`,
    [
      id,
      actor,
      randomUUID(),
      "0".repeat(64),
      values.status ?? "PENDING",
      values.dispatched === false ? null : new Date(),
      values.attempts ?? 0,
      values.artifactId ?? null,
      values.errorCode ?? null,
    ],
  );
  return id;
}

async function job(id: string, target: Pool = pool): Promise<JobRow> {
  const { rows } = await target.query<JobRow>(
    "SELECT * FROM export_jobs WHERE id = $1",
    [id],
  );
  return rows[0];
}

async function queueRows(exportJobId: string): Promise<QueueRow[]> {
  const { rows } = await pool.query<QueueRow>(
    `SELECT id, state::text AS state, retry_count, retry_limit, retry_delay, retry_backoff,
            singleton_key, started_on, start_after, output
       FROM pgboss.job WHERE name = $1 AND data->>'exportJobId' = $2 ORDER BY created_on, id`,
    [QUEUE, exportJobId],
  );
  return rows;
}

async function queueRow(queueId: string): Promise<QueueRow> {
  const { rows } = await pool.query<QueueRow>(
    `SELECT id, state::text AS state, retry_count, retry_limit, retry_delay, retry_backoff,
            singleton_key, started_on, start_after, output
       FROM pgboss.job WHERE id = $1`,
    [queueId],
  );
  return rows[0];
}

// TS 발송 루프(packages/server/jobs/queue.ts)와 같은 값으로 등록한다.
async function send(exportJobId: string): Promise<string> {
  const id = await boss.send(
    QUEUE,
    { exportJobId, actorId },
    { singletonKey: exportJobId },
  );
  return id!;
}

// 대상 큐 행 1건을 선점한다. 대기 시각(start_after)이 미래면 지금으로 당기고, 다른 행보다 먼저
// 잡히도록 priority를 높인다(fetch는 priority desc, created_on 순).
async function fetchRow(queueId: string): Promise<void> {
  await pool.query(
    `UPDATE pgboss.job SET priority = 100,
        start_after = LEAST(start_after, now())
      WHERE id = $1`,
    [queueId],
  );
  const fetched = await boss.fetch(QUEUE);
  expect(fetched.map((item) => item.id)).toEqual([queueId]);
}

async function failRow(queueId: string): Promise<{ failedAt: number }> {
  const failedAt = Date.now();
  await boss.fail(QUEUE, queueId, { message: "synthetic failure" });
  await pool.query("UPDATE pgboss.job SET priority = 0 WHERE id = $1", [
    queueId,
  ]);
  return { failedAt };
}

const live = (rows: QueueRow[]) =>
  rows.filter((row) => row.output?.reconciledBy !== "export-reconcile");

// timestamptz(마이크로초)를 JS Date(밀리초)로 읽고 다시 쓰면 1ms 안에서 달라질 수 있다.
function expectSameTime(actual: Date | null, expected: Date | null) {
  expect(actual).not.toBeNull();
  expect(Math.abs(actual!.getTime() - expected!.getTime())).toBeLessThanOrEqual(
    1,
  );
}

// pg-boss 행을 만들고 n회 선점, 실패시킨다(TS Worker 실패와 같다).
async function queueWithFailures(
  exportJobId: string,
  failures: number,
): Promise<string> {
  const queueId = await send(exportJobId);
  for (let i = 0; i < failures; i++) {
    await fetchRow(queueId);
    await failRow(queueId);
  }
  return queueId;
}

beforeAll(async () => {
  admin = new Pool({ connectionString: serverUrl.toString(), max: 1 });
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.query(`CREATE DATABASE ${emptyDbName}`);
  tsx("scripts/migrate.ts", testUrl);
  tsx("scripts/boss-init.ts", testUrl);
  tsx("scripts/migrate.ts", emptyUrl);
  pool = new Pool({ connectionString: testUrl, max: 3 });
  emptyPool = new Pool({ connectionString: emptyUrl, max: 2 });
  boss = new PgBoss({
    connectionString: testUrl,
    schema: "pgboss",
    max: 2,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
  });
  boss.on("error", (error) => console.error(error));
  await boss.start();
  const users = await Promise.all(
    [pool, emptyPool].map((target) =>
      target.query<{ id: string }>(
        `INSERT INTO app_users (issuer, subject, role_code, data_scope)
         VALUES ('test-fixture', $1, 'ADMIN', 'ALL') RETURNING id`,
        [`reconcile-${suffix}`],
      ),
    ),
  );
  actorId = users[0].rows[0].id;
  fileRoot = await mkdtemp(join(tmpdir(), "ax-reconcile-files-"));
  await writeFile(join(fileRoot, ".ax-storage-marker"), "test");
  outDir = await mkdtemp(join(tmpdir(), "ax-reconcile-out-"));
}, 180_000);

afterAll(async () => {
  await boss?.stop({ graceful: false });
  await pool?.end();
  await emptyPool?.end();
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${emptyDbName} WITH (FORCE)`);
    await admin.end();
  }
  if (fileRoot) await rm(fileRoot, { recursive: true, force: true });
  if (outDir) await rm(outDir, { recursive: true, force: true });
}, 60_000);

beforeEach(async () => {
  await pool.query("DELETE FROM pgboss.job WHERE name = $1", [QUEUE]);
  await pool.query("DELETE FROM export_jobs");
  await pool.query("DELETE FROM file_objects");
  await pool.query("UPDATE export_switch SET owner = 'node'");
  // 0039가 빈 DB를 rust로 두므로 0039 전 Node 설치 상태로 되돌린다.
  await emptyPool.query("UPDATE export_switch SET owner = 'node'");
});

describe("export-reconcile --takeover", () => {
  it("pg-boss 실패 0~3회와 최종 실패를 시도 수로 환산하고 재시도 지연을 보존한다", async () => {
    // 실패 0회: 선점만 된 active(TS가 RUNNING을 커밋한 뒤 중단)
    const active = await insertJob({ status: "RUNNING" });
    const activeQueue = await send(active);
    await fetchRow(activeQueue);
    const ranges: Array<[number, number]> = [
      [5, 10],
      [10, 20],
      [20, 40],
    ];
    const cases: Array<{ id: string; queueId: string; failedAt: number }> = [];
    for (let failures = 1; failures <= 3; failures++) {
      const id = await insertJob({ status: "FAILED" });
      const queueId = await send(id);
      let failedAt = 0;
      for (let i = 0; i < failures; i++) {
        await fetchRow(queueId);
        ({ failedAt } = await failRow(queueId));
      }
      const row = await queueRow(queueId);
      expect(row.state).toBe("retry");
      expect(row.retry_count).toBe(failures - 1);
      const delay = (row.start_after.getTime() - failedAt) / 1000;
      expect(delay).toBeGreaterThanOrEqual(ranges[failures - 1][0] - 1);
      expect(delay).toBeLessThanOrEqual(ranges[failures - 1][1] + 1);
      cases.push({ id, queueId, failedAt });
    }
    const exhausted = await insertJob({ status: "FAILED" });
    const exhaustedQueue = await queueWithFailures(exhausted, 4);
    expect(await queueRow(exhaustedQueue)).toMatchObject({
      state: "failed",
      retry_count: 3,
    });
    const startAfter = await Promise.all(
      cases.map(async (c) => (await queueRow(c.queueId)).start_after),
    );

    mustReconcile("--takeover");

    const activeJob = await job(active);
    expect(activeJob).toMatchObject({
      status: "PENDING",
      attempts: 1,
      owner: "rust",
    });
    expect(
      Math.abs(activeJob.next_run_at!.getTime() - Date.now()),
    ).toBeLessThan(60_000);
    for (const [index, c] of cases.entries()) {
      expect(await job(c.id)).toMatchObject({
        status: "FAILED",
        attempts: index + 1,
        owner: "rust",
        next_run_at: startAfter[index],
      });
    }
    expect(await job(exhausted)).toMatchObject({
      status: "FAILED",
      attempts: 4,
      error_code: "GENERATION_FAILED",
    });
    // 살아 있는 큐 행은 취소되고, 모든 대상 행에 표시가 남는다.
    expect(await queueRow(activeQueue)).toMatchObject({ state: "cancelled" });
    expect((await queueRow(cases[0].queueId)).output).toMatchObject({
      message: "synthetic failure",
      reconciledBy: "export-reconcile",
    });
    expect(await queueRow(exhaustedQueue)).toMatchObject({
      state: "failed",
      output: { reconciledBy: "export-reconcile" },
    });
    expect(
      (await pool.query("SELECT owner FROM export_switch")).rows[0].owner,
    ).toBe("rust");
    // 새 INSERT는 owner를 지정하지 않아도 rust다.
    expect((await job(await insertJob())).owner).toBe("rust");
  });

  it("두 번 실행해도 attempts, status, next_run_at, owner가 같다", async () => {
    const firstFailure = await insertJob({ status: "FAILED" });
    const firstQueue = await queueWithFailures(firstFailure, 1);
    const startAfter = (await queueRow(firstQueue)).start_after;
    const pending = await insertJob({ status: "PENDING", dispatched: false });
    const running = await insertJob({ status: "RUNNING" });
    await queueWithFailures(running, 2);
    const succeeded = await insertJob({ status: "SUCCEEDED", attempts: 4 });

    mustReconcile("--takeover");
    const ids = [firstFailure, pending, running, succeeded];
    const snapshot = async () =>
      Promise.all(
        ids.map(async (id) => {
          const row = await job(id);
          return [row.attempts, row.status, row.next_run_at, row.owner];
        }),
      );
    const first = await snapshot();
    mustReconcile("--takeover");
    expect(await snapshot()).toEqual(first);
    expect(await job(firstFailure)).toMatchObject({
      attempts: 1,
      status: "FAILED",
      next_run_at: startAfter,
    });
    expect(await job(pending)).toMatchObject({
      attempts: 0,
      status: "PENDING",
      next_run_at: null,
    });
    expect(await job(running)).toMatchObject({
      attempts: 2,
      status: "PENDING",
    });

    const result = JSON.parse(
      await readFile(join(outDir, "export-reconcile.json"), "utf8"),
    );
    const runs = result.runs.slice(-2);
    expect(runs.map((run: { rows: unknown[] }) => run.rows.length)).toEqual([
      4, 0,
    ]);
    expect(runs[0].switchOwner).toBe("rust");
    expect(
      runs[0].rows.find((row: { id: string }) => row.id === firstFailure),
    ).toMatchObject({
      rule: "queued",
      after: { status: "FAILED", attempts: 1 },
      queueJobs: [{ state: "retry", retryCount: 0, attempts: 1 }],
    });
  });

  it("같은 작업의 retry 행과 created 행이 함께 있으면 attempts = 1", async () => {
    const id = await insertJob({ status: "FAILED" });
    const retry = await queueWithFailures(id, 1);
    const created = await send(id);
    expect((await queueRows(id)).map((row) => row.state)).toEqual([
      "retry",
      "created",
    ]);
    const earliest = [
      (await queueRow(retry)).start_after,
      (await queueRow(created)).start_after,
    ].sort((a, b) => a.getTime() - b.getTime())[0];

    mustReconcile("--takeover");

    expect(await job(id)).toMatchObject({
      attempts: 1,
      status: "FAILED",
      next_run_at: earliest,
    });
    expect((await queueRows(id)).map((row) => row.state)).toEqual([
      "cancelled",
      "cancelled",
    ]);
  });

  it("발송됐는데 큐 이력이 없는 RUNNING, PENDING, FAILED와 미발송 RUNNING은 attempts = 4, FAILED", async () => {
    const running = await insertJob({ status: "RUNNING" });
    const pending = await insertJob({ status: "PENDING" });
    const failed = await insertJob({ status: "FAILED", errorCode: "KEEP_ME" });
    const undispatchedRunning = await insertJob({
      status: "RUNNING",
      dispatched: false,
    });
    const undispatchedPending = await insertJob({ dispatched: false });

    mustReconcile("--takeover");

    for (const id of [running, pending, undispatchedRunning])
      expect(await job(id)).toMatchObject({
        attempts: 4,
        status: "FAILED",
        error_code: "GENERATION_FAILED",
      });
    expect(await job(failed)).toMatchObject({
      attempts: 4,
      status: "FAILED",
      error_code: "KEEP_ME",
    });
    expect(await job(undispatchedPending)).toMatchObject({
      attempts: 0,
      status: "PENDING",
      owner: "rust",
    });
  });

  it("RUNNING에 retry 행 둘이 각 2회를 소비했으면 attempts = 4, FAILED", async () => {
    const id = await insertJob({ status: "RUNNING" });
    const first = await queueWithFailures(id, 2);
    const second = await queueWithFailures(id, 2);
    for (const queueId of [first, second])
      expect(await queueRow(queueId)).toMatchObject({
        state: "retry",
        retry_count: 1,
      });

    mustReconcile("--takeover");

    expect(await job(id)).toMatchObject({
      attempts: 4,
      status: "FAILED",
      error_code: "GENERATION_FAILED",
    });
  });

  it("SUCCEEDED 행은 큐 행이 active로 남아 있어도 SUCCEEDED를 유지한다", async () => {
    const fileId = randomUUID();
    const objectKey = `2026/12/${fileId}`;
    await pool.query(
      `INSERT INTO file_objects (id, owner_kind, owner_id, original_name, size, content_type, sha256,
          backend_id, object_key, state, scan_status)
       VALUES ($1, 'EXPORT', $1, 'employee-list.xlsx', 1, 'application/octet-stream', $2, 'fs', $3,
          'AVAILABLE', 'WAIVED')`,
      [fileId, "a".repeat(64), objectKey],
    );
    const id = await insertJob({ status: "SUCCEEDED", artifactId: fileId });
    const queueId = await send(id);
    await fetchRow(queueId);

    mustReconcile("--takeover");

    expect(await job(id)).toMatchObject({
      status: "SUCCEEDED",
      attempts: 0,
      owner: "rust",
      artifact_object_key: objectKey,
      artifact_reserved_id: null,
    });
    expect(await queueRow(queueId)).toMatchObject({
      state: "cancelled",
      output: { reconciledBy: "export-reconcile" },
    });
  });

  it("pgboss 스키마가 없는 빈 DB(migrate만 적용)에서도 오류 없이 끝나고, 복귀는 명확히 실패한다", async () => {
    const emptyActor = (
      await emptyPool.query<{ id: string }>(
        "SELECT id FROM app_users WHERE subject = $1",
        [`reconcile-${suffix}`],
      )
    ).rows[0].id;
    const running = await insertJob(
      { status: "RUNNING" },
      emptyPool,
      emptyActor,
    );
    const pending = await insertJob(
      { dispatched: false },
      emptyPool,
      emptyActor,
    );
    const takeover = reconcile("--takeover", { url: emptyUrl });
    expect(takeover.stderr).toBe("");
    expect(takeover.status).toBe(0);
    expect(
      (await emptyPool.query("SELECT owner FROM export_switch")).rows[0].owner,
    ).toBe("rust");
    expect(await job(running, emptyPool)).toMatchObject({
      attempts: 4,
      status: "FAILED",
      owner: "rust",
    });
    expect(await job(pending, emptyPool)).toMatchObject({
      attempts: 0,
      status: "PENDING",
      owner: "rust",
    });
    const result = JSON.parse(await readFile(takeover.output, "utf8"));
    expect(result.runs.at(-1)).toMatchObject({
      mode: "takeover",
      pgboss: false,
    });

    const rollback = reconcile("--rollback", { url: emptyUrl });
    expect(rollback.status).toBe(1);
    expect(rollback.stderr).toContain("pgboss 스키마가 없습니다");
    expect(
      (await emptyPool.query("SELECT owner FROM export_switch")).rows[0].owner,
    ).toBe("rust");
  });
});

describe("export-reconcile --rollback", () => {
  async function rustOwned() {
    const retrying = await insertJob({ status: "FAILED" });
    await queueWithFailures(retrying, 1);
    const pending = await insertJob({ dispatched: false });
    const succeeded = await insertJob({ status: "SUCCEEDED", attempts: 4 });
    const exhausted = await insertJob({ status: "FAILED", attempts: 4 });
    mustReconcile("--takeover");
    // Rust Worker 시도를 재현한다: 하나는 2번째 시도 중(RUNNING), 하나는 4번째 시도 중 중단.
    const running = await insertJob({ dispatched: false });
    await pool.query(
      `UPDATE export_jobs SET status = 'RUNNING', attempts = 2, lease_until = now() + interval '5 minutes',
          lease_token = gen_random_uuid(), next_run_at = now() + interval '30 seconds'
        WHERE id = $1`,
      [running],
    );
    const lastAttempt = await insertJob({ dispatched: false });
    await pool.query(
      `UPDATE export_jobs SET status = 'RUNNING', attempts = 4, lease_until = now() - interval '1 minute',
          lease_token = gen_random_uuid() WHERE id = $1`,
      [lastAttempt],
    );
    return { retrying, pending, succeeded, exhausted, running, lastAttempt };
  }

  it("두 번 실행해도 작업당 큐 행이 하나이고 남은 재시도와 지연을 보존한다", async () => {
    const ids = await rustOwned();
    const before = await job(ids.retrying);
    const runningBefore = await job(ids.running);

    mustReconcile("--rollback");
    mustReconcile("--rollback");

    expect(
      (await pool.query("SELECT owner FROM export_switch")).rows[0].owner,
    ).toBe("node");
    const retryingRows = live(await queueRows(ids.retrying));
    expect(retryingRows).toHaveLength(1);
    expect(retryingRows[0]).toMatchObject({
      state: "created",
      singleton_key: ids.retrying,
      retry_limit: 2,
      retry_delay: 10,
      retry_backoff: true,
    });
    expectSameTime(retryingRows[0].start_after, before.next_run_at);
    expect(await job(ids.retrying)).toMatchObject({
      status: "FAILED",
      attempts: 1,
      owner: "node",
    });

    const runningRows = live(await queueRows(ids.running));
    expect(runningRows).toHaveLength(1);
    expect(runningRows[0]).toMatchObject({
      retry_limit: 1,
      retry_delay: 20,
    });
    expectSameTime(runningRows[0].start_after, runningBefore.next_run_at);
    const running = await job(ids.running);
    expect(running).toMatchObject({
      status: "PENDING",
      attempts: 2,
      owner: "node",
      lease_until: null,
      lease_token: null,
    });
    expect(running.dispatched_at).not.toBeNull();

    expect(await job(ids.lastAttempt)).toMatchObject({
      status: "FAILED",
      attempts: 4,
      error_code: "GENERATION_FAILED",
      owner: "node",
    });
    for (const id of [ids.lastAttempt, ids.succeeded, ids.exhausted])
      expect(live(await queueRows(id))).toHaveLength(0);
    expect(await job(ids.succeeded)).toMatchObject({
      status: "SUCCEEDED",
      owner: "node",
    });
  });

  it("미발송 PENDING(attempts 0)은 등록하지 않는다", async () => {
    const id = await insertJob({ dispatched: false });
    mustReconcile("--takeover");
    mustReconcile("--rollback");
    expect(await queueRows(id)).toHaveLength(0);
    expect(await job(id)).toMatchObject({
      status: "PENDING",
      owner: "node",
      dispatched_at: null,
    });
  });

  it("등록 직후 중단(트랜잭션 롤백)한 뒤 다시 실행해도 큐 행이 하나다", async () => {
    const ids = await rustOwned();
    const interrupted = reconcile("--rollback", {
      env: {
        APP_PROFILE: "test",
        EXPORT_RECONCILE_ABORT_AFTER_SEND: ids.running,
      },
    });
    expect(interrupted.status).toBe(1);
    expect(interrupted.stderr).toContain("시험 중단");
    expect(live(await queueRows(ids.running))).toHaveLength(0);
    expect(await job(ids.running)).toMatchObject({
      owner: "rust",
      status: "RUNNING",
    });

    mustReconcile("--rollback");
    expect(live(await queueRows(ids.running))).toHaveLength(1);
    expect(live(await queueRows(ids.retrying))).toHaveLength(1);
    expect(await job(ids.running)).toMatchObject({
      owner: "node",
      status: "PENDING",
    });
  });

  it("고아 파일만 지우고 메타데이터가 있는 파일은 남긴다", async () => {
    const orphanJob = await insertJob({ status: "FAILED" });
    await queueWithFailures(orphanJob, 1);
    const keptJob = await insertJob({ status: "FAILED" });
    await queueWithFailures(keptJob, 1);
    mustReconcile("--takeover");
    const orphanId = randomUUID();
    const orphanKey = `2026/01/${orphanId}`;
    const keptId = randomUUID();
    const keptKey = `2026/02/${keptId}`;
    for (const key of [orphanKey, keptKey]) {
      await mkdir(join(fileRoot, key, ".."), { recursive: true });
      await writeFile(join(fileRoot, key), "synthetic artifact");
    }
    await pool.query(
      `INSERT INTO file_objects (id, owner_kind, owner_id, original_name, size, content_type, sha256,
          backend_id, object_key, state, scan_status)
       VALUES ($1, 'EXPORT', $2, 'employee-list.xlsx', 18, 'application/octet-stream', $3, 'fs', $4,
          'PENDING', 'WAIVED')`,
      [keptId, keptJob, "b".repeat(64), keptKey],
    );
    await pool.query(
      "UPDATE export_jobs SET artifact_reserved_id = $2, artifact_object_key = $3 WHERE id = $1",
      [orphanJob, orphanId, orphanKey],
    );
    await pool.query(
      "UPDATE export_jobs SET artifact_id = $2, artifact_object_key = $3 WHERE id = $1",
      [keptJob, keptId, keptKey],
    );

    mustReconcile("--rollback");
    mustReconcile("--rollback");

    expect(existsSync(join(fileRoot, orphanKey))).toBe(false);
    expect(existsSync(join(fileRoot, keptKey))).toBe(true);
    expect(await job(orphanJob)).toMatchObject({
      artifact_reserved_id: null,
      artifact_object_key: null,
      owner: "node",
    });
    expect(await job(keptJob)).toMatchObject({
      artifact_id: keptId,
      artifact_object_key: keptKey,
    });
  });
});

describe("export-reconcile 왕복", () => {
  it("인수, 복귀, Node 선점 전 재인수에서 누적 시도 수를 보존하고 총 실행이 4회를 넘지 않는다", async () => {
    let runs = 0;
    const id = await insertJob({ status: "FAILED" });
    // Node 1회 실패
    await queueWithFailures(id, 1);
    runs += 1;
    mustReconcile("--takeover");
    expect(await job(id)).toMatchObject({ attempts: 1, status: "FAILED" });
    // Rust 1회 실패(claim이 attempts를 올리고 재시도 지연을 기록한 상태)
    await pool.query(
      "UPDATE export_jobs SET attempts = 2, next_run_at = now() + interval '15 seconds' WHERE id = $1",
      [id],
    );
    runs += 1;
    const rustNextRun = (await job(id)).next_run_at;

    mustReconcile("--rollback");
    mustReconcile("--takeover");
    const retaken = await job(id);
    expect(retaken).toMatchObject({
      attempts: 2,
      status: "FAILED",
      owner: "rust",
    });
    expectSameTime(retaken.next_run_at, rustNextRun);

    mustReconcile("--rollback");
    const [registered] = live(await queueRows(id));
    expect(registered).toMatchObject({ retry_limit: 1, retry_delay: 20 });
    // Node가 남은 시도를 모두 쓴다.
    await fetchRow(registered.id);
    await failRow(registered.id);
    runs += 1;
    await fetchRow(registered.id);
    await failRow(registered.id);
    runs += 1;
    expect(await queueRow(registered.id)).toMatchObject({ state: "failed" });
    await pool.query(
      "UPDATE pgboss.job SET start_after = now() WHERE id = $1",
      [registered.id],
    );
    expect(await boss.fetch(QUEUE)).toEqual([]);
    expect(runs).toBe(4);

    mustReconcile("--takeover");
    expect(await job(id)).toMatchObject({
      attempts: 4,
      status: "FAILED",
      owner: "rust",
    });
    mustReconcile("--takeover");
    expect((await job(id)).attempts).toBe(4);
  });
});
