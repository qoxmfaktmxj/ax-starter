import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// scripts/lock-inventory.mjs를 가상 저장소(--root)에서 실행한다. 사원 일괄 편집 잠금이 rust 경로일 때
// Rust 쪽이 키 계산이나 주석뿐이면 대응이 없다고 판정해야 한다.
const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true })));

const employeeLock = `
export async function batch(actor: string, request: { requestId: string }) {
  const advisoryKey = createHash("sha256")
    .update(\`\${actor}:employee.batch:\${request.requestId}\`)
    .digest()
    .readBigInt64BE(0);
  await tx.execute(sql\`SELECT pg_advisory_xact_lock(\${advisoryKey})\`);
}
`;

function run(rust: string) {
  const root = mkdtempSync(join(tmpdir(), "lock-inv-"));
  roots.push(root);
  const files: Record<string, string> = {
    "packages/server/employees/service.ts": employeeLock,
    "tests/api/upstreams.json": JSON.stringify({
      default: "next",
      routes: { "/api/employees": "rust" },
    }),
    "crates/org/src/employees.rs": rust,
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const result = spawnSync(
    process.execPath,
    ["scripts/lock-inventory.mjs", "--root", root],
    { encoding: "utf8" },
  );
  return { status: result.status, out: result.stdout + result.stderr };
}

describe("lock-inventory", () => {
  it("sha256_key 계산과 주석만 있으면 사원 일괄 편집 잠금 대응이 아니다", () => {
    const { status, out } = run(`
pub fn key(actor: &str, request_id: &str) -> i64 {
    // lock::xact_key(tx, lock::sha256_key(&format!("{actor}:employee.batch:{request_id}")))
    /// lock::xact_key(tx, ":employee.batch:")
    /* lock::xact_text(tx, ":employee.batch:") /* 중첩 */ */
    lock::sha256_key(&format!("{actor}:employee.batch:{request_id}"))
}
`);
    expect(out).toContain("Rust 대응 없음 (실패: 모듈이 rust)");
    expect(out).toContain("(키 계산, 대응 아님)");
    expect(status).toBe(1);
  });

  it("키를 인자로 잠그면 대응이다", () => {
    const { status, out } = run(`
const NOTE: &str = "// 주석이 아닌 문자열";
pub async fn batch(tx: &mut Tx, actor: &str, request_id: &str) -> Result<(), ApiProblem> {
    lock::xact_key(tx, lock::sha256_key(&format!("{actor}:employee.batch:{request_id}"))).await
}
`);
    expect(out).toContain("PASS");
    expect(status).toBe(0);
  });

  it("let으로 만든 sha256 키를 잠가도 대응이다", () => {
    const { status, out } = run(`
pub async fn batch(tx: &mut Tx, actor: &str, request_id: &str) -> Result<(), ApiProblem> {
    let key = lock::sha256_key(&format!("{actor}:employee.batch:{request_id}"));
    lock::xact_key(tx, key).await
}
`);
    expect(out).toContain("PASS");
    expect(status).toBe(0);
  });
});
