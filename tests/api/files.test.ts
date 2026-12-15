import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  api,
  type ApiResponse,
  type Client,
  db,
  expectUpstream,
  RawBody,
} from "./harness";

// 사원 첨부(GET|POST /api/employees/[id]/files, GET /api/files/[id]/content, DELETE /api/files/[id]).
// tests/integration/files.test.ts의 "file state" 시험을 HTTP로 옮기고(원본은 Task 10.4까지 둔다),
// multipart 형식, 크기 413, 파일 없음 422, 형식 검사, 파일명 정제, 내려받기 헤더, 권한, 행 범위,
// 삭제 경합 409를 더한다. 저장소 직접 호출과 applyFileScanResult는 crates/groupware/tests의
// storage.rs, files_scan.rs가 맡는다.
// 로그인은 언제나 Caddy를 거친다. AX_RECORD_SIDE=rust면 첨부 경로만 같은 쿠키로 api:8081에 직접 보낸다.
// 목록은 정렬이 없어(files/service.ts:100-117) 기록을 실행마다 같게 하려고 시험 사원의 첨부 행을
// 먼저 지우고, 목록을 부를 때 보이는 행이 하나 이하가 되게 한다.
const rust = process.env.AX_RECORD_SIDE === "rust";
const FILE_ROOT = process.env.FILE_ROOT ?? "/data/files";
const ORG_A = "11111111-1111-4111-8111-111111111111";
const EMP = "00000000-0000-4000-8000-000000000003"; // ORG_A
const EMP4 = "00000000-0000-4000-8000-000000000004"; // ORG_A
const OTHER = "00000000-0000-4000-8000-000000000013"; // ORG_B
const MISSING = "f0000000-0000-4000-8000-0000000000ff";
const BOUNDARY = "ax-files-test-boundary";
const USERS = { self: "api-files-self", noscope: "api-files-noscope" };
const FIXTURE = readFileSync("tests/fixtures/local-allowed.png");
const FIXTURE_SHA = createHash("sha256").update(FIXTURE).digest("hex");
const PDF = Buffer.from("%PDF-1.4\n% synthetic test document\n%%EOF\n");

const problem = z
  .object({ code: z.string(), message: z.string(), correlationId: z.uuid() })
  .strict();
const state = z.enum(["AVAILABLE", "QUARANTINED"]);
const uploaded = z
  .object({
    fileId: z.uuid(),
    state,
    scanStatus: z.enum(["WAIVED", "NOT_SCANNED"]),
  })
  .strict();
const listed = z
  .object({
    rows: z.array(
      z
        .object({
          id: z.uuid(),
          originalName: z.string(),
          size: z.number().int(),
          contentType: z.string(),
          state: z.string(),
          scanStatus: z.string(),
          createdAt: z.iso.datetime(),
        })
        .strict(),
    ),
  })
  .strict();
const deleted = z
  .object({ state: z.enum(["DELETE_PENDING", "DELETED"]) })
  .strict();

type Part = {
  name: string;
  filename?: string;
  type?: string;
  headers?: string;
  data: Buffer | string;
};

// 고정 경계의 multipart 본문(기록의 sha256이 실행마다 같다).
function multipart(...parts: Part[]) {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    let head = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${part.name}"`;
    if (part.filename !== undefined) head += `; filename="${part.filename}"`;
    head += "\r\n";
    if (part.type) head += `Content-Type: ${part.type}\r\n`;
    if (part.headers) head += part.headers;
    chunks.push(
      Buffer.from(head + "\r\n"),
      Buffer.from(part.data),
      Buffer.from("\r\n"),
    );
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`));
  return new RawBody(Buffer.concat(chunks));
}
const MULTIPART = {
  "content-type": `multipart/form-data; boundary=${BOUNDARY}`,
};
const png = (data: Buffer = FIXTURE, filename = "local-allowed.png") =>
  multipart({ name: "file", filename, type: "image/png", data });

// 첨부 경로만 rust로 직접 보낸다(사원 단건 GET /api/employees/[id]는 Caddy를 거친다. Task 4.3부터 rust다).
const filePath = (path: string) =>
  /^\/api\/employees\/[^/]+\/files$/.test(path) ||
  path.startsWith("/api/files/");

async function call(
  c: Client,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiResponse> {
  const res = await (rust && filePath(path) ? api.via("rust", c) : c).request(
    method,
    path,
    body,
    headers,
  );
  expectUpstream(res, path);
  return res;
}
const list = (c: Client, employeeId: string) =>
  call(c, "GET", `/api/employees/${employeeId}/files`);
const upload = (
  c: Client,
  employeeId: string,
  body: RawBody,
  headers: Record<string, string> = MULTIPART,
) => call(c, "POST", `/api/employees/${employeeId}/files`, body, headers);
const download = (c: Client, id: string) =>
  call(c, "GET", `/api/files/${id}/content`);
const remove = (c: Client, id: string, headers?: Record<string, string>) =>
  call(c, "DELETE", `/api/files/${id}`, undefined, headers);

function expectProblem(
  res: ApiResponse,
  status: number,
  code: string,
  message: string,
) {
  expect({ status: res.status, body: res.body }).toMatchObject({
    status,
    body: { code, message },
  });
  problem.parse(res.body);
}

async function clock(): Promise<Date> {
  const { rows } = await db.query<{ t: Date }>("select clock_timestamp() t");
  return rows[0]!.t;
}

// t 이후 그 계정이 남긴 감사(action 순).
async function audits(username: string, since: Date) {
  const { rows } = await db.query(
    `select a.action, a.outcome, a.subject_ids as "subjectIds"
       from audit_events a join app_users u on u.id = a.actor_id
      where u.issuer = 'local-password' and u.subject = $1 and a.occurred_at >= $2
      order by a.action, a.outcome`,
    [username, since],
  );
  return rows;
}

async function fileRow(id: string) {
  const { rows } = await db.query(
    `select owner_kind, owner_id, original_name, size::int as size, content_type, sha256, backend_id,
            object_key, state, scan_status, row_version, waiver_by, waiver_reason,
            extract(epoch from waiver_expires_at - now()) / 86400 as waiver_days,
            deleted_at is not null as deleted
       from file_objects where id = $1`,
    [id],
  );
  return rows[0];
}

async function clearFiles() {
  await db.query(
    `delete from file_objects where owner_kind = 'EMPLOYEE' and owner_id = any($1::uuid[])`,
    [[EMP, OTHER]],
  );
}

let admin: Client;
let manager: Client;
let requester: Client;

beforeAll(async () => {
  await clearFiles();
  admin = await api.as("hr-admin");
  manager = await api.as("org-manager");
  requester = await api.as("purchase-user");
});

afterAll(async () => {
  await clearFiles();
  await api.cleanup();
});

describe("files", () => {
  it("익명은 401, 다른 출처 쓰기는 인증보다 먼저 403이다", async () => {
    const anonymous = api.anonymous();
    expectProblem(
      await list(anonymous, EMP),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    expectProblem(
      await upload(anonymous, EMP, png(), {
        ...MULTIPART,
        origin: "http://evil.example",
      }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await upload(anonymous, EMP, png()),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    expectProblem(
      await download(anonymous, MISSING),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    expectProblem(
      await remove(anonymous, MISSING, { origin: "http://evil.example" }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
    expectProblem(
      await remove(anonymous, MISSING),
      401,
      "UNAUTHENTICATED",
      "로그인이 필요합니다",
    );
    // 인증된 계정도 다른 출처면 403이다.
    expectProblem(
      await upload(admin, EMP, png(), {
        ...MULTIPART,
        origin: "http://evil.example",
      }),
      403,
      "FORBIDDEN",
      "허용되지 않은 요청 출처입니다",
    );
  });

  it("권한이 없으면 사원과 첨부를 찾기 전에 403이다", async () => {
    expectProblem(
      await list(requester, EMP),
      403,
      "FORBIDDEN",
      "첨부 조회 권한이 없습니다",
    );
    expectProblem(
      await upload(requester, MISSING, png()),
      403,
      "FORBIDDEN",
      "첨부 권한이 없습니다",
    );
    expectProblem(
      await download(requester, MISSING),
      403,
      "FORBIDDEN",
      "다운로드 권한이 없습니다",
    );
    expectProblem(
      await remove(requester, MISSING),
      403,
      "FORBIDDEN",
      "삭제 권한이 없습니다",
    );
    // org-manager는 file.delete가 없다.
    expectProblem(
      await remove(manager, MISSING),
      403,
      "FORBIDDEN",
      "삭제 권한이 없습니다",
    );
  });

  it("multipart가 아니거나 file 필드가 파일이 아니면 422다", async () => {
    expectProblem(
      await upload(admin, MISSING, new RawBody("{}"), {
        "content-type": "application/json",
      }),
      422,
      "VALIDATION",
      "파일 요청 형식이 올바르지 않습니다",
    );
    // boundedFormData는 "multipart/form-data;"로 시작해야 한다.
    expectProblem(
      await upload(admin, MISSING, png(), {
        "content-type": "multipart/form-data",
      }),
      422,
      "VALIDATION",
      "파일 요청 형식이 올바르지 않습니다",
    );
    for (const body of [
      multipart({ name: "note", data: "메모" }),
      multipart({ name: "note", filename: "a.png", data: FIXTURE }),
      multipart({ name: "file", data: "파일 아님" }),
      // FormData.get은 첫 항목을 돌려준다.
      multipart(
        { name: "file", data: "문자열" },
        { name: "file", filename: "a.png", type: "image/png", data: FIXTURE },
      ),
    ]) {
      const res = await upload(admin, EMP, body);
      expect(res.status).toBe(422);
      expect(problem.parse(res.body)).toMatchObject({
        code: "VALIDATION",
        message: "파일을 선택하세요",
      });
    }
  });

  it("multipart 해석 실패는 500이고 빈 파일 이름은 형식 오류다", async () => {
    const raw = (text: string, contentType: string) =>
      upload(admin, EMP, new RawBody(text), { "content-type": contentType });
    const withBoundary = `multipart/form-data; boundary=${BOUNDARY}`;
    // FormData 해석(Response.formData) 실패는 errorResponse가 500으로 바꾼다.
    for (const res of [
      await raw("garbage", withBoundary),
      await raw("", withBoundary),
      await raw(`--${BOUNDARY}\r\n`, "multipart/form-data; charset=utf-8"),
    ])
      expectProblem(res, 500, "INTERNAL", "요청을 처리하지 못했습니다");
    expectProblem(
      await raw(`--${BOUNDARY}--\r\n`, withBoundary),
      422,
      "VALIDATION",
      "파일을 선택하세요",
    );
    expectProblem(
      await upload(
        admin,
        EMP,
        multipart({
          name: "file",
          filename: "",
          type: "image/png",
          data: FIXTURE,
        }),
      ),
      422,
      "VALIDATION",
      "PNG 또는 PDF 파일만 업로드할 수 있습니다",
    );
    // filename*(RFC 5987) 이름도 읽는다. 내용이 PNG가 아니라 형식 오류다.
    expectProblem(
      await raw(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename*=UTF-8''%EB%B3%B4.png\r\n` +
          `Content-Type: image/png\r\n\r\nabc\r\n--${BOUNDARY}--\r\n`,
        withBoundary,
      ),
      422,
      "VALIDATION",
      "파일 형식이 올바르지 않습니다",
    );
  });

  it("본문이나 파일이 5 MiB를 넘거나 빈 파일이면 413이다", async () => {
    // 본문 상한(5 MiB + 32 KiB)은 Content-Length로 먼저 거절한다.
    expectProblem(
      await upload(
        admin,
        EMP,
        png(Buffer.alloc(5 * 1024 * 1024 + 32 * 1024 + 1, 1)),
      ),
      413,
      "FILE_TOO_LARGE",
      "파일은 5 MiB 이하여야 합니다",
    );
    const over = Buffer.alloc(5 * 1024 * 1024 + 1, 0);
    FIXTURE.copy(over);
    expectProblem(
      await upload(admin, EMP, png(over)),
      413,
      "FILE_TOO_LARGE",
      "파일은 5 MiB 이하여야 합니다",
    );
    expectProblem(
      await upload(admin, EMP, png(Buffer.alloc(0))),
      413,
      "FILE_TOO_LARGE",
      "파일은 5 MiB 이하여야 합니다",
    );
    // 파일 크기는 사원 확인 뒤에 본다.
    expectProblem(
      await upload(admin, MISSING, png(over)),
      404,
      "NOT_FOUND",
      "사원을 찾을 수 없습니다",
    );
  });

  // 한도 안의 큰 본문을 읽기 전에 거절해도 Caddy를 거쳐 깨끗한 401, 403이다(502가 아니다). Next(Node)와 Rust
  // 모두 응답 뒤 남은 본문을 버리며 읽는다. 3회 되풀이해 연결 끊김 경합을 본다.
  it("한도 안 큰 업로드도 읽기 전 거절은 401, 403이다", async () => {
    const big = Buffer.alloc(5 * 1024 * 1024, 7);
    FIXTURE.copy(big);
    const anonymous = api.anonymous();
    for (let round = 0; round < 3; round += 1) {
      expectProblem(
        await upload(anonymous, EMP, png(big)),
        401,
        "UNAUTHENTICATED",
        "로그인이 필요합니다",
      );
      expectProblem(
        await upload(admin, EMP, png(big), {
          ...MULTIPART,
          origin: "http://evil.example",
        }),
        403,
        "FORBIDDEN",
        "허용되지 않은 요청 출처입니다",
      );
      expectProblem(
        await upload(requester, EMP, png(big)),
        403,
        "FORBIDDEN",
        "첨부 권한이 없습니다",
      );
    }
  });

  it("확장자, MIME, 첫 바이트가 PNG나 PDF여야 한다", async () => {
    const cases: [Part, string][] = [
      [
        { name: "file", filename: "a.txt", type: "text/plain", data: "a" },
        "PNG 또는 PDF 파일만 업로드할 수 있습니다",
      ],
      [
        {
          name: "file",
          filename: "a.png",
          type: "application/pdf",
          data: FIXTURE,
        },
        "PNG 또는 PDF 파일만 업로드할 수 있습니다",
      ],
      [
        { name: "file", filename: "a.png", data: FIXTURE },
        "PNG 또는 PDF 파일만 업로드할 수 있습니다",
      ],
      [
        { name: "file", filename: "a.png", type: "image/png", data: PDF },
        "파일 형식이 올바르지 않습니다",
      ],
      [
        {
          name: "file",
          filename: "a.pdf",
          type: "application/pdf",
          data: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), PDF]),
        },
        "파일 형식이 올바르지 않습니다",
      ],
      // 정제 뒤 200자로 자르면 확장자가 사라진다.
      [
        {
          name: "file",
          filename: "가".repeat(200) + ".png",
          type: "image/png",
          data: FIXTURE,
        },
        "PNG 또는 PDF 파일만 업로드할 수 있습니다",
      ],
    ];
    for (const [part, message] of cases)
      expectProblem(
        await upload(admin, EMP, multipart(part)),
        422,
        "VALIDATION",
        message,
      );
  });

  it("고정 시험 파일만 면제하고 나머지는 격리한다", async () => {
    expect(listed.parse((await list(admin, EMP)).body)).toEqual({ rows: [] });

    const since = await clock();
    const first = await upload(admin, EMP, png());
    expect(first.status).toBe(201);
    const allowed = uploaded.parse(first.body);
    expect(allowed).toMatchObject({ state: "AVAILABLE", scanStatus: "WAIVED" });
    expect(await audits("hr-admin", since)).toEqual([
      {
        action: "employee.sensitive_read",
        outcome: "SUCCESS",
        subjectIds: [EMP],
      },
      { action: "file.upload", outcome: "SUCCESS", subjectIds: [EMP] },
    ]);
    const row = await fileRow(allowed.fileId);
    expect(row).toMatchObject({
      owner_kind: "EMPLOYEE",
      owner_id: EMP,
      original_name: "local-allowed.png",
      size: FIXTURE.length,
      content_type: "image/png",
      sha256: FIXTURE_SHA,
      backend_id: "fs",
      state: "AVAILABLE",
      scan_status: "WAIVED",
      row_version: 1,
      waiver_by: "system:local-fixture-policy",
      waiver_reason: "LOCAL_SYNTHETIC_FIXTURE",
      deleted: false,
    });
    expect(Number(row.waiver_days)).toBeGreaterThan(29.99);
    expect(Number(row.waiver_days)).toBeLessThan(30.01);
    const now = new Date();
    expect(row.object_key).toBe(
      `${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}/${allowed.fileId}`,
    );
    // 임시 파일(0600)을 하드 링크로 게시하고 임시 이름은 지운다.
    const path = join(FILE_ROOT, row.object_key);
    const info = await stat(path);
    expect(info.mode & 0o777).toBe(0o600);
    expect(info.nlink).toBe(1);
    expect(info.size).toBe(FIXTURE.length);
    expect(
      (await readdir(dirname(path))).filter((name) =>
        name.startsWith(allowed.fileId),
      ),
    ).toEqual([allowed.fileId]);

    const rows = listed.parse((await list(admin, EMP)).body).rows;
    expect(rows).toEqual([
      expect.objectContaining({
        id: allowed.fileId,
        originalName: "local-allowed.png",
        size: FIXTURE.length,
        contentType: "image/png",
        state: "AVAILABLE",
        scanStatus: "WAIVED",
      }),
    ]);

    const fetchedAt = await clock();
    const got = await download(admin, allowed.fileId);
    expect(got.status).toBe(200);
    expect(got.body).toEqual({ bytes: FIXTURE.length, sha256: FIXTURE_SHA });
    // route는 Content-Length를 넣지만 Next는 스트림 응답을 chunked로 보내며 이 헤더를 뺀다.
    // Rust는 route 의도대로 보낸다. 있으면 파일 크기와 같아야 한다.
    expect(got.headers["content-length"] ?? String(FIXTURE.length)).toBe(
      String(FIXTURE.length),
    );
    expect(got.headers).toMatchObject({
      "content-type": "image/png",
      "content-disposition": `attachment; filename="download"; filename*=UTF-8''local-allowed.png`,
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
    });
    expect(await audits("hr-admin", fetchedAt)).toEqual([
      {
        action: "employee.sensitive_read",
        outcome: "SUCCESS",
        subjectIds: [EMP],
      },
      { action: "file.download", outcome: "STARTED", subjectIds: [EMP] },
    ]);

    const changed = Buffer.from(FIXTURE);
    changed[changed.length - 5] ^= 1;
    const second = await upload(admin, EMP, png(changed, "other.png"));
    expect(second.status).toBe(201);
    const unknown = uploaded.parse(second.body);
    expect(unknown).toMatchObject({
      state: "QUARANTINED",
      scanStatus: "NOT_SCANNED",
    });
    expectProblem(
      await download(admin, unknown.fileId),
      403,
      "FORBIDDEN",
      "다운로드할 수 없는 파일입니다",
    );
    const removedAt = await clock();
    const removed = await remove(admin, unknown.fileId);
    expect(removed.status).toBe(200);
    expect(deleted.parse(removed.body)).toEqual({ state: "DELETE_PENDING" });
    expect(await audits("hr-admin", removedAt)).toEqual([
      {
        action: "employee.sensitive_read",
        outcome: "SUCCESS",
        subjectIds: [EMP],
      },
      { action: "file.delete", outcome: "SUCCESS", subjectIds: [EMP] },
    ]);
    // worker(jobs/queue.ts deletePendingFiles, 5초 주기)가 DELETE_PENDING을 DELETED로 바꿀 수 있다.
    const removedRow = await fileRow(unknown.fileId);
    expect(removedRow).toMatchObject({
      scan_status: "NOT_SCANNED",
      row_version: 2,
      deleted: true,
    });
    expect(["DELETE_PENDING", "DELETED"]).toContain(removedRow.state);
    // 이미 삭제 대기거나 삭제됐으면 그 상태를 돌려주고 감사를 남기지 않는다.
    // 응답이 worker 시점에 따라 달라지지 않게 DELETED로 고정한 뒤 부른다.
    await db.query(`update file_objects set state = 'DELETED' where id = $1`, [
      unknown.fileId,
    ]);
    const againAt = await clock();
    const again = await remove(admin, unknown.fileId);
    expect(again.status).toBe(200);
    expect(deleted.parse(again.body)).toEqual({ state: "DELETED" });
    expect(await audits("hr-admin", againAt)).toEqual([
      {
        action: "employee.sensitive_read",
        outcome: "SUCCESS",
        subjectIds: [EMP],
      },
    ]);
    expect(await fileRow(unknown.fileId)).toMatchObject({ row_version: 2 });
    expectProblem(
      await download(admin, unknown.fileId),
      403,
      "FORBIDDEN",
      "다운로드할 수 없는 파일입니다",
    );
    expect(
      listed.parse((await list(admin, EMP)).body).rows.map((r) => r.id),
    ).toEqual([allowed.fileId]);

    // 면제 기한이 지나면 내려받을 수 없다.
    await db.query(
      `update file_objects set waiver_expires_at = to_timestamp(0) where id = $1`,
      [allowed.fileId],
    );
    expectProblem(
      await download(admin, allowed.fileId),
      403,
      "FORBIDDEN",
      "다운로드할 수 없는 파일입니다",
    );
    expect(deleted.parse((await remove(admin, allowed.fileId)).body)).toEqual({
      state: "DELETE_PENDING",
    });
    expectProblem(
      await download(admin, allowed.fileId),
      403,
      "FORBIDDEN",
      "다운로드할 수 없는 파일입니다",
    );
  });

  it("PDF와 대문자 확장자, 대문자 MIME을 받는다", async () => {
    const pdf = await upload(
      admin,
      EMP,
      multipart({
        name: "file",
        filename: "doc.pdf",
        type: "application/pdf",
        data: PDF,
      }),
    );
    expect(pdf.status).toBe(201);
    const pdfFile = uploaded.parse(pdf.body);
    expect(pdfFile).toMatchObject({
      state: "QUARANTINED",
      scanStatus: "NOT_SCANNED",
    });
    expect(await fileRow(pdfFile.fileId)).toMatchObject({
      original_name: "doc.pdf",
      content_type: "application/pdf",
      size: PDF.length,
    });
    await remove(admin, pdfFile.fileId);

    const upper = await upload(
      admin,
      EMP,
      multipart({
        name: "file",
        filename: "SCAN.PNG",
        type: "IMAGE/PNG",
        data: FIXTURE,
      }),
    );
    expect(upper.status).toBe(201);
    const upperFile = uploaded.parse(upper.body);
    expect(await fileRow(upperFile.fileId)).toMatchObject({
      original_name: "SCAN.PNG",
      content_type: "image/png",
      scan_status: "WAIVED",
    });
    const got = await download(admin, upperFile.fileId);
    expect(got.headers["content-type"]).toBe("image/png");
    await remove(admin, upperFile.fileId);
  });

  // Node formData()(undici)는 Content-Transfer-Encoding이 정확히 base64인 part를 Buffer.from(text, "base64")로
  // 푼다. quoted-printable 같은 다른 값과 대문자 BASE64는 원문 그대로다.
  it("base64 전송 인코딩 part는 풀고 다른 전송 인코딩은 그대로 받는다", async () => {
    const encoded = FIXTURE.toString("base64").replace(/.{76}/g, "$&\r\n");
    const b64 = await upload(
      admin,
      EMP,
      multipart({
        name: "file",
        filename: "b64.png",
        type: "image/png",
        headers: "Content-Transfer-Encoding: base64\r\n",
        data: encoded,
      }),
    );
    expect(b64.status).toBe(201);
    const b64File = uploaded.parse(b64.body);
    expect(b64File).toMatchObject({ state: "AVAILABLE", scanStatus: "WAIVED" });
    expect(await fileRow(b64File.fileId)).toMatchObject({
      original_name: "b64.png",
      size: FIXTURE.length,
      sha256: FIXTURE_SHA,
    });
    const got = await download(admin, b64File.fileId);
    expect(got.body).toEqual({ bytes: FIXTURE.length, sha256: FIXTURE_SHA });
    await remove(admin, b64File.fileId);

    const qp = await upload(
      admin,
      EMP,
      multipart({
        name: "file",
        filename: "qp.pdf",
        type: "application/pdf",
        headers: "Content-Transfer-Encoding: quoted-printable\r\n",
        data: PDF,
      }),
    );
    expect(qp.status).toBe(201);
    const qpFile = uploaded.parse(qp.body);
    expect(await fileRow(qpFile.fileId)).toMatchObject({ size: PDF.length });
    await remove(admin, qpFile.fileId);

    expectProblem(
      await upload(
        admin,
        EMP,
        multipart({
          name: "file",
          filename: "upper.png",
          type: "image/png",
          headers: "Content-Transfer-Encoding: BASE64\r\n",
          data: encoded,
        }),
      ),
      422,
      "VALIDATION",
      "파일 형식이 올바르지 않습니다",
    );
  });

  it("파일명에서 경로 구분자, 제어 문자, 따옴표, 세미콜론을 빼고 RFC 5987로 내려준다", async () => {
    const name = "보고서 a\\b;c (최종)!*~'#%&+,=@$[]^`{|}.png";
    const sanitized = "보고서 abc (최종)!*~'#%&+,=@$[]^`{|}.png";
    const res = await upload(admin, EMP, png(FIXTURE, name));
    expect(res.status).toBe(201);
    const file = uploaded.parse(res.body);
    expect(await fileRow(file.fileId)).toMatchObject({
      original_name: sanitized,
      scan_status: "WAIVED",
    });
    const got = await download(admin, file.fileId);
    expect(got.status).toBe(200);
    expect(got.headers["content-disposition"]).toBe(
      `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(sanitized)}`,
    );
    await remove(admin, file.fileId);
  });

  it("행 범위 밖 사원과 없는 첨부는 404, 범위가 없으면 403이다", async () => {
    const since = await clock();
    expect(listed.parse((await list(manager, EMP)).body)).toEqual({
      rows: [],
    });
    // org-manager는 급여 열을 읽지 못해 조회 감사를 남기지 않는다.
    expect(await audits("org-manager", since)).toEqual([]);
    expectProblem(
      await list(manager, OTHER),
      404,
      "NOT_FOUND",
      "사원을 찾을 수 없습니다",
    );
    expectProblem(
      await upload(manager, OTHER, png()),
      404,
      "NOT_FOUND",
      "사원을 찾을 수 없습니다",
    );
    const other = uploaded.parse((await upload(admin, OTHER, png())).body);
    expectProblem(
      await download(manager, other.fileId),
      404,
      "NOT_FOUND",
      "사원을 찾을 수 없습니다",
    );
    await remove(admin, other.fileId);

    const self = await api.createUser({
      username: USERS.self,
      role: "ORG_MANAGER",
      orgId: ORG_A,
      dataScope: "SELF",
      employeeId: EMP,
    });
    expect((await list(self, EMP)).status).toBe(200);
    expectProblem(
      await list(self, EMP4),
      404,
      "NOT_FOUND",
      "사원을 찾을 수 없습니다",
    );
    const noscope = await api.createUser({
      username: USERS.noscope,
      role: "ORG_MANAGER",
      orgId: ORG_A,
      dataScope: "SELF",
    });
    expectProblem(
      await list(noscope, EMP),
      403,
      "FORBIDDEN",
      "접근 범위가 없습니다",
    );

    expectProblem(
      await list(admin, MISSING),
      404,
      "NOT_FOUND",
      "사원을 찾을 수 없습니다",
    );
    expectProblem(
      await download(admin, MISSING),
      404,
      "NOT_FOUND",
      "첨부를 찾을 수 없습니다",
    );
    expectProblem(
      await remove(admin, MISSING),
      404,
      "NOT_FOUND",
      "첨부를 찾을 수 없습니다",
    );
    // 사원 첨부가 아닌 파일 행도 찾을 수 없다.
    const foreign = randomUUID();
    await db.query(
      `insert into file_objects (id, owner_kind, owner_id, original_name, size, content_type, sha256,
                                 backend_id, object_key, state, scan_status)
       values ($1, 'EXPORT', $2, 'x.png', 1, 'image/png', $3, 'fs', $4, 'AVAILABLE', 'CLEAN')`,
      [foreign, EMP, FIXTURE_SHA, `2000/01/${foreign}`],
    );
    try {
      expectProblem(
        await download(admin, foreign),
        404,
        "NOT_FOUND",
        "첨부를 찾을 수 없습니다",
      );
      expectProblem(
        await remove(admin, foreign),
        404,
        "NOT_FOUND",
        "첨부를 찾을 수 없습니다",
      );
    } finally {
      await db.query(`delete from file_objects where id = $1`, [foreign]);
    }
  });

  it("UUID가 아닌 경로 값은 DB가 거절해 500이다", async () => {
    for (const res of [
      await list(admin, "not-a-uuid"),
      await download(admin, "not-a-uuid"),
      await remove(admin, "not-a-uuid"),
    ])
      expectProblem(res, 500, "INTERNAL", "요청을 처리하지 못했습니다");
    // Postgres uuid 입력은 대문자, 중괄호, 하이픈 없는 형식을 받는다.
    for (const id of [EMP.toUpperCase(), `{${EMP}}`, EMP.replaceAll("-", "")])
      expect((await list(admin, id)).status).toBe(200);
  });

  it("삭제 사이에 행 버전이 바뀌면 409다", async () => {
    const file = uploaded.parse(
      (await upload(admin, EMP, png(FIXTURE, "race.png"))).body,
    );
    // 삭제는 사원 조회 감사(employee.sensitive_read)를 쓴 뒤 행 버전을 조건으로 갱신한다.
    // 그 감사가 들어올 때 행 버전을 올려 경합을 결정적으로 만든다.
    await db.query(`
      create or replace function api_files_bump() returns trigger language plpgsql as $$
      begin
        update file_objects set row_version = row_version + 1 where id = '${file.fileId}';
        return new;
      end $$;
      create trigger api_files_bump after insert on audit_events for each row
        when (new.action = 'employee.sensitive_read' and new.subject_ids ? '${EMP}')
        execute function api_files_bump();
    `);
    const since = await clock();
    try {
      expectProblem(
        await remove(admin, file.fileId),
        409,
        "CONFLICT",
        "파일 상태가 변경됐습니다. 다시 시도하세요",
      );
    } finally {
      await db.query(`
        drop trigger api_files_bump on audit_events;
        drop function api_files_bump();
      `);
    }
    expect(await audits("hr-admin", since)).toEqual([
      {
        action: "employee.sensitive_read",
        outcome: "SUCCESS",
        subjectIds: [EMP],
      },
    ]);
    expect(await fileRow(file.fileId)).toMatchObject({
      state: "AVAILABLE",
      row_version: 2,
      deleted: false,
    });
    expect(deleted.parse((await remove(admin, file.fileId)).body)).toEqual({
      state: "DELETE_PENDING",
    });
  });

  it("사원 단건 조회는 Task 4.3부터 Caddy에서 rust다", async () => {
    const res = await admin.request("GET", `/api/employees/${EMP}`);
    expect(res.status).toBe(200);
    expectUpstream(res, `/api/employees/${EMP}`);
    if (!res.direct) expect(res.headers["x-ax-upstream"]).toBe("rust");
  });
});
