// 출력 작업(export_jobs) 소유권을 Node Worker에서 Rust Worker로 넘기는 대사 스크립트(Task 9.1 Step 3).
// 사용법: node scripts/export-reconcile.mjs --takeover [--output <경로>]
//   환경 변수: DATABASE_URL(필수)
//   결과 표: 기본 output/export-reconcile.json. 실행마다 runs 배열에 1건을 더한다.
//
// 인수(--takeover): 한 트랜잭션에서 export_jobs 테이블 잠금, export_switch.owner = 'rust', owner = 'node' 행 대사.
//   pg-boss 행은 data->>'exportJobId'로 연결하고, 이 스크립트 표시(output.reconciledBy)가 있는 행은 다시 더하지 않는다.
//   행별 시도 수는 started_on IS NULL이면 0, 아니면 retry_count + 1이다(pg-boss는 다시 선점할 때만 retry_count를 올린다).
//   pgboss 스키마가 없으면(Rust Worker 단독 구성) 모든 행의 대상 큐 행이 없는 것으로 같은 규칙을 적용한다.
// 복귀(--rollback)는 Task 10.4에서 Node Worker와 pg-boss를 지우면서 없앴다.
// 다시 실행해도 결과가 같다. 이미 넘긴 행은 대상이 아니다.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import pg from "pg";

const QUEUE = "employee-export";
const MARKER = "export-reconcile";
const LIVE_STATES = new Set(["created", "retry", "active"]);
const MAX_ATTEMPTS = 4;

function parseArgs(argv) {
  const modes = argv.filter((arg) => arg === "--takeover");
  if (modes.length !== 1)
    throw new Error(
      "사용법: node scripts/export-reconcile.mjs --takeover [--output <경로>]",
    );
  const outputIndex = argv.indexOf("--output");
  const output =
    outputIndex >= 0
      ? argv[outputIndex + 1]
      : join("output", "export-reconcile.json");
  if (!output) throw new Error("--output에 경로가 필요합니다");
  return { mode: modes[0].slice(2), output: resolve(output) };
}

async function hasPgBoss(client) {
  const { rows } = await client.query(
    "SELECT to_regclass('pgboss.job') IS NOT NULL AS present",
  );
  return rows[0].present;
}

function queueAttempts(row) {
  return row.started_on == null ? 0 : row.retry_count + 1;
}

function iso(value) {
  return value == null ? null : new Date(value).toISOString();
}

// 인수 규칙 1)~5). job은 export_jobs 행, queue는 대상 큐 행 목록이다.
function planTakeover(job, queue) {
  const plan = {
    status: job.status,
    attempts: job.attempts,
    errorCode: job.error_code,
    nextRunAt: job.next_run_at,
    nextRunNow: false,
    clearLease: true,
    rule: "",
  };
  if (job.status === "SUCCEEDED" || job.status === "DENIED") {
    plan.clearLease = false;
    plan.rule = "terminal";
    return plan;
  }
  const consumed = queue.reduce((sum, row) => sum + queueAttempts(row), 0);
  plan.attempts = queue.some((row) => row.state === "failed")
    ? MAX_ATTEMPTS
    : Math.min(MAX_ATTEMPTS, job.attempts + consumed);
  const live = queue.filter((row) => LIVE_STATES.has(row.state));
  const exhaust = (rule) => {
    plan.attempts = MAX_ATTEMPTS;
    plan.status = "FAILED";
    plan.errorCode = job.error_code || "GENERATION_FAILED";
    plan.rule = rule;
    return plan;
  };
  if (plan.attempts >= MAX_ATTEMPTS) return exhaust("exhausted");
  if (live.length > 0) {
    if (job.status === "RUNNING") plan.status = "PENDING";
    if (live.some((row) => row.state === "active")) plan.nextRunNow = true;
    else
      plan.nextRunAt = live
        .map((row) => new Date(row.start_after))
        .reduce((a, b) => (a <= b ? a : b));
    plan.rule = "queued";
    return plan;
  }
  if (job.status === "PENDING" && job.dispatched_at == null) {
    plan.rule = "undispatched";
    return plan;
  }
  return exhaust("no-live-queue");
}

async function takeover(client, rows) {
  await client.query("BEGIN");
  try {
    await client.query("LOCK TABLE export_jobs IN SHARE ROW EXCLUSIVE MODE");
    await client.query("UPDATE export_switch SET owner = 'rust'");
    const pgboss = await hasPgBoss(client);
    const { rows: jobs } = await client.query(
      `SELECT id, status, attempts, next_run_at, dispatched_at, error_code, artifact_id
         FROM export_jobs WHERE owner = 'node' ORDER BY created_at, id`,
    );
    for (const job of jobs) {
      const queue = pgboss
        ? (
            await client.query(
              `SELECT id, state::text AS state, retry_count, started_on, start_after
                 FROM pgboss.job
                WHERE name = $1 AND data->>'exportJobId' = $2
                  AND output->>'reconciledBy' IS DISTINCT FROM $3
                ORDER BY created_on, id FOR UPDATE`,
              [QUEUE, job.id, MARKER],
            )
          ).rows
        : [];
      const plan = planTakeover(job, queue);
      const { rows: updated } = await client.query(
        `UPDATE export_jobs SET
            status = $2, attempts = $3, error_code = $4,
            next_run_at = CASE WHEN $5::boolean THEN now() ELSE $6::timestamptz END,
            lease_until = CASE WHEN $7::boolean THEN NULL ELSE lease_until END,
            lease_token = CASE WHEN $7::boolean THEN NULL ELSE lease_token END,
            artifact_object_key = CASE WHEN artifact_id IS NULL THEN artifact_object_key
              ELSE (SELECT f.object_key FROM file_objects f WHERE f.id = export_jobs.artifact_id) END,
            artifact_reserved_id = CASE WHEN artifact_id IS NULL THEN artifact_reserved_id ELSE NULL END,
            owner = 'rust', updated_at = now()
          WHERE id = $1
          RETURNING status, attempts, next_run_at, artifact_object_key`,
        [
          job.id,
          plan.status,
          plan.attempts,
          plan.errorCode,
          plan.nextRunNow,
          plan.nextRunAt,
          plan.clearLease,
        ],
      );
      if (queue.length > 0)
        await client.query(
          `UPDATE pgboss.job SET
              state = CASE WHEN state::text IN ('completed', 'failed', 'cancelled') THEN state
                ELSE 'cancelled'::pgboss.job_state END,
              completed_on = CASE WHEN state::text IN ('completed', 'failed', 'cancelled') THEN completed_on
                ELSE now() END,
              output = (CASE WHEN output IS NULL THEN '{}'::jsonb
                WHEN jsonb_typeof(output) = 'object' THEN output
                ELSE jsonb_build_object('value', output) END)
                || jsonb_build_object('reconciledBy', $3::text)
            WHERE name = $1 AND id = ANY($2::uuid[])`,
          [QUEUE, queue.map((row) => row.id), MARKER],
        );
      rows.push({
        id: job.id,
        rule: plan.rule,
        before: {
          status: job.status,
          attempts: job.attempts,
          nextRunAt: iso(job.next_run_at),
        },
        after: {
          status: updated[0].status,
          attempts: updated[0].attempts,
          nextRunAt: iso(updated[0].next_run_at),
          artifactObjectKey: updated[0].artifact_object_key,
        },
        queueJobs: queue.map((row) => ({
          id: row.id,
          state: row.state,
          retryCount: row.retry_count,
          attempts: queueAttempts(row),
        })),
      });
    }
    await client.query("COMMIT");
    return { pgboss };
  } catch (error) {
    await client.query("ROLLBACK");
    rows.length = 0;
    throw error;
  }
}

async function appendResult(path, run) {
  let document = { runs: [] };
  try {
    const parsed = JSON.parse(await readFile(path, "utf8"));
    if (Array.isArray(parsed?.runs)) document = parsed;
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
  }
  document.runs.push(run);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(document, null, 2)}\n`);
}

async function main() {
  const { mode, output } = parseArgs(process.argv.slice(2));
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL이 필요합니다");
  const client = new pg.Client({ connectionString });
  await client.connect();
  const run = { mode, startedAt: new Date().toISOString(), rows: [] };
  try {
    const result = await takeover(client, run.rows);
    const { rows } = await client.query("SELECT owner FROM export_switch");
    Object.assign(run, result, { switchOwner: rows[0]?.owner ?? null });
    run.finishedAt = new Date().toISOString();
    await appendResult(output, run);
    console.log(
      `${mode}: ${run.rows.length}건 처리, export_switch.owner = ${run.switchOwner}, 결과 ${output}`,
    );
  } catch (error) {
    run.error = error instanceof Error ? error.message : String(error);
    run.finishedAt = new Date().toISOString();
    await appendResult(output, run).catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
