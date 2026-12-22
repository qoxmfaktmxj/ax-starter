import { createHash, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { beforeAll, afterAll, expect, it } from "vitest";
import { z } from "zod";
import {
  payrollPayoutDownload,
  payrollPayoutWorkbookType,
  type PayrollPayout,
  type PayrollPayoutRow,
  type PayrollSnapshot,
} from "../../packages/contracts/payroll";
import { monthEnd } from "../../packages/core/day-work";
import { documentNumber } from "./document-number";
import {
  api,
  db,
  expectUpstream,
  type ApiResponse,
  type Client,
} from "./harness";
import {
  payrollUser,
  seedKnownSalaryProfiles,
  deleteKnownSalaryProfiles,
  payrollRequest,
} from "./fixtures/payroll";
import { accountId } from "./fixtures/finance";

// 수식 시작 문자 앞에는 작은따옴표가 붙어야 한다.
const spreadsheetText = (value: string) =>
  /^[=+\-@\t\r\n]/.test(value) ? "'" + value : value;
// 계정별 차대 잔액. 계정이 없는 이전 확정본은 기본 계정을 쓴다.
function journalLines(amounts: PayrollSnapshot["amounts"], net: string) {
  const balances = new Map<string, bigint>([["2200", -BigInt(net)]]);
  for (const { kind, amount, accountCode } of amounts) {
    const earning = kind === "earning";
    const code = accountCode ?? (earning ? "5100" : "2300");
    balances.set(
      code,
      (balances.get(code) ?? 0n) + (earning ? BigInt(amount) : -BigInt(amount)),
    );
  }
  return [...balances]
    .filter(([, balance]) => balance !== 0n)
    .map(([code, balance]) => ({
      code,
      debit: String(balance > 0n ? balance : 0n),
      credit: String(balance < 0n ? -balance : 0n),
    }));
}

const root = "/api/payroll/payout";
const month = "2025-11",
  bulkMonth = "2025-10";
const orgId = randomUUID(),
  otherOrg = randomUUID();
const staff = [orgId, orgId, orgId, otherOrg].map((org, index) => ({
  id: randomUUID(),
  orgId: org,
  employeeNo: "000PAY" + index,
  name: index ? "지급 검사 사원" : "=1+1",
}));
const [a, b, draft, foreign] = staff;
const extra = Array.from({ length: 26 }, (_, i) => ({
  id: randomUUID(),
  orgId,
  employeeNo: i === 0 ? "@E1" : "000BULK" + String(i).padStart(2, "0"),
  name: i === 0 ? '=HYPERLINK("https://example.invalid")' : "합성 대사 " + i,
}));
const people = [...staff, ...extra];
const actors: string[] = [];
type User = Awaited<ReturnType<typeof payrollUser>>;
let manager: User, outsider: User, employeeActor: User, revoked: User;
let owns = false;
const filter = new URLSearchParams({ orgId, month });

beforeAll(async () => {
  const occupied = await db.query(
    `select 'org' from organizations where id=any($1) or code in ('=APIPAYOUT','APIPAYOUTB')
      union all select 'employee' from employees where id=any($2) or employee_no=any($3)
      union all select 'period' from finance_periods where month=any($4) and closed_at is not null`,
    [
      [orgId, otherOrg],
      people.map((p) => p.id),
      people.map((p) => p.employeeNo),
      [month, bulkMonth],
    ],
  );
  expect(occupied.rows, "급여 지급 시험 키 중복").toEqual([]);
  await db.query(
    "insert into organizations(id,code,name) values ($1,'=APIPAYOUT','+급여 지급 대사 검사 조직'),($2,'APIPAYOUTB','급여 지급 외부 조직')",
    [orgId, otherOrg],
  );
  owns = true;
  await db.query(
    `insert into employees(id,org_id,employee_no,name,hire_date,monthly_salary)
    select id,"orgId","employeeNo",name,'2021-01-01',3000000 from jsonb_to_recordset($1::jsonb)
    as x(id uuid,"orgId" uuid,"employeeNo" text,name text)`,
    [JSON.stringify(people)],
  );
  manager = await payrollUser("api-payout-manager", "HR_ADMIN", "ORG", orgId);
  outsider = await payrollUser("api-payout-other", "HR_ADMIN", "ORG", otherOrg);
  employeeActor = await payrollUser(
    "api-payout-self",
    "PURCHASE_REQUESTER",
    "SELF",
    orgId,
    a.id,
  );
  revoked = await payrollUser("api-payout-revoke", "HR_ADMIN", "ORG", orgId);
  actors.push(
    ...[manager, outsider, employeeActor, revoked].map((user) => user.actorId),
  );
  const ids = staff.map((p) => p.id);
  await db.query(
    `insert into day_work_closures(org_id,employee_id,month,days,version,closed_by)
    select org_id,id,$2,'[]',$3,$4 from employees where id=any($1)`,
    [ids, month, "a".repeat(64), manager.actorId],
  );
  await seedKnownSalaryProfiles(ids);
});

afterAll(async () => {
  if (!owns) return;
  const orgs = [orgId, otherOrg];
  const ids = people.map((p) => p.id);
  const runs =
    "select id from payroll_runs where employee_id=any($1) and org_id=any($2)";
  await db.query(
    `delete from finance_ledger_entries where journal_id in (${runs})`,
    [ids, orgs],
  );
  await db.query(`delete from finance_journals where id in (${runs})`, [
    ids,
    orgs,
  ]);
  await db.query(
    "delete from payroll_runs where employee_id=any($1) and org_id=any($2)",
    [ids, orgs],
  );
  await db.query("delete from payroll_items where org_id=$1", [orgId]);
  await db.query("delete from command_results where actor_id=any($1)", [
    actors,
  ]);
  await db.query("delete from day_work_closures where employee_id=any($1)", [
    ids,
  ]);
  await api.cleanup();
  await deleteKnownSalaryProfiles(staff.map((p) => p.id));
  await db.query("delete from employees where id=any($1) and org_id=any($2)", [
    ids,
    orgs,
  ]);
  await db.query("delete from organizations where id=any($1)", [orgs]);
});

const writePayroll = async (c: Client, body: unknown) =>
  z
    .strictObject({ id: z.uuid() })
    .parse(await payrollRequest(c, "/api/payroll", body));
type Source = {
  id: string;
  row_version: number;
  finalized_at: Date;
  snapshot: PayrollSnapshot;
  journal_version: number | null;
  sequence: string | null;
  posting_date: string | null;
  posted_at: Date | null;
  legs: [string, string, string, string][];
};

// 전표 번호와 버전은 실행마다 바뀐다. DB의 확정 급여와 순서가 있는 분개 행으로 원본 digest 입력을 재구성한다.
async function expectedReport(month: string) {
  const {
    rows: [organization],
  } = await db.query<PayrollPayout["organization"]>(
    "select id,code,name from organizations where id=$1",
    [orgId],
  );
  const { rows: sources } = await db.query<Source>(
    `select p.id,p.row_version,p.finalized_at,p.snapshot,j.row_version as journal_version,j.sequence::text,
          j.posting_date::text,j.posted_at,
          coalesce(jsonb_agg(jsonb_build_array(l.id,a.code,l.debit::text,l.credit::text) order by l.ordinal)
            filter(where l.id is not null),'[]'::jsonb) as legs
       from payroll_runs p left join finance_journals j on j.id=p.id
       left join finance_ledger_entries l on l.journal_id=j.id left join finance_accounts a on a.id=l.account_id
       where p.org_id=$1 and p.month=$2 and p.finalized_at is not null
       group by p.id,j.id order by p.snapshot->>'employeeNo',p.id`,
    [orgId, month],
  );
  const signature = sources.map((s) => [
    s.id,
    s.row_version,
    s.finalized_at,
    s.journal_version,
    s.posted_at,
    s.legs,
  ]);
  const rows: PayrollPayoutRow[] = sources.map((s) => {
    const {
      employeeNo,
      employeeName,
      payDate,
      gross,
      deductions,
      net,
      amounts,
    } = s.snapshot;
    const payable = s.legs.reduce(
      (n, [, code, debit, credit]) =>
        code === "2200" ? n + BigInt(credit) - BigInt(debit) : n,
      0n,
    );
    const lines = journalLines(amounts, net);
    const matched =
      s.posting_date === monthEnd(month + "-01") &&
      BigInt(gross) === BigInt(deductions) + BigInt(net) &&
      lines.length === s.legs.length &&
      lines.every((line) =>
        s.legs.some(
          ([, code, debit, credit]) =>
            line.code === code &&
            line.debit === debit &&
            line.credit === credit,
        ),
      );
    return {
      employeeNo,
      employeeName,
      payDate,
      gross,
      deductions,
      net,
      journalNo: s.sequence ? documentNumber("journal", s.sequence) : null,
      postingDate: s.posting_date,
      ledgerPayable: s.posted_at ? String(payable) : null,
      reconciliation: !s.posted_at
        ? "unposted"
        : matched
          ? "matched"
          : "mismatch",
    };
  });
  const sum = (key: "gross" | "deductions" | "net" | "ledgerPayable") =>
    String(rows.reduce((n, row) => n + BigInt(row[key] ?? "0"), 0n));
  const totals = {
    count: rows.length,
    gross: sum("gross"),
    deductions: sum("deductions"),
    net: sum("net"),
    ledgerPayable: sum("ledgerPayable"),
    unmatched: rows.filter((r) => r.reconciliation !== "matched").length,
  };
  const version = createHash("sha256")
    .update(JSON.stringify([organization, month, rows, signature]))
    .digest("hex");
  return {
    organization,
    month,
    rows,
    totals,
    version,
    ids: sources.map((s) => s.id),
  };
}

type Report = Awaited<ReturnType<typeof expectedReport>>;
const versions = new Map<string, string>(),
  journals = new Map<string, string>();
const stable = (v: unknown) =>
  typeof v === "string" ? (journals.get(v) ?? v) : v;

// 일반 응답과 같은 JSONL 형식에 검산을 마친 번호와 실제 XLSX 셀을 남긴다. 인증 헤더와 파일 바이트는 기록하지 않는다.
function record(
  suffix: string,
  params: URLSearchParams,
  res: ApiResponse,
  body: unknown,
) {
  const query = new URLSearchParams(params);
  const version = query.get("version");
  if (version && versions.has(version))
    query.set("version", versions.get(version)!);
  const path = root + suffix + "?" + query;
  const headers = Object.fromEntries(
    [
      "content-type",
      "content-disposition",
      "cache-control",
      "x-content-type-options",
    ].map((name) => [name, res.headers[name]]),
  );
  appendFileSync(
    join(
      process.env.AX_RECORD_ROOT ?? "output/api-record",
      process.env.AX_RECORD_SIDE ?? "next",
      "payroll-payout.jsonl",
    ),
    JSON.stringify({
      method: "GET",
      path,
      requestHeaders: {},
      requestBody: null,
      status: res.status,
      headers,
      body,
      direct: res.direct,
    }) + "\n",
  );
}

async function get(client: Client, suffix: string, params: URLSearchParams) {
  const c =
    process.env.AX_RECORD_SIDE === "rust" ? api.via("rust", client) : client;
  const path = root + suffix + "?" + params;
  const result = await c.request("GET", path, undefined, {}, () => true);
  expectUpstream(result, path);
  if (result.status !== 200) {
    record(suffix, params, result, result.body);
    const problem = z
      .strictObject({
        code: z.string(),
        message: z.string(),
        correlationId: z.uuid(),
      })
      .parse(result.body);
    throw Object.assign(new Error(problem.message), problem, {
      status: result.status,
    });
  }
  return result;
}

async function readPayrollPayout(c: Client, params: URLSearchParams) {
  const res = await get(c, "", params);
  const expected = await expectedReport(params.get("month")!);
  const page = Number(params.get("page") ?? 1);
  const rows = expected.rows.slice((page - 1) * 25, page * 25);
  const actual = res.body as PayrollPayout;
  expect(actual).toEqual({
    organization: expected.organization,
    month: expected.month,
    version: expected.version,
    totals: expected.totals,
    page,
    rows,
    hasNext: expected.rows.length > page * 25,
    mayDownload: expected.totals.count > 0 && expected.totals.unmatched === 0,
  });
  if (!versions.has(actual.version))
    versions.set(actual.version, "payout-" + (versions.size + 1));
  for (const row of expected.rows)
    if (row.journalNo && !journals.has(row.journalNo))
      journals.set(row.journalNo, "journal-" + (journals.size + 1));
  record("", params, res, {
    ...actual,
    version: versions.get(actual.version),
    rows: actual.rows.map((r) => ({ ...r, journalNo: stable(r.journalNo) })),
  });
  return actual;
}
const amount = (value: string) =>
  value.replace(/^-/, "").length <= 15 ? Number(value) : value;

async function inspectSheet(raw: Buffer, report: Report) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(raw).buffer);
  expect(book.worksheets.map((sheet) => sheet.name)).toEqual([
    "급여 지급 대사표",
  ]);
  const sheet = book.worksheets[0];
  const { organization, month, totals } = report;
  const rows: (string | number | null)[][] = [
    ["급여 지급 대사표"],
    [
      "귀속월",
      month,
      "조직코드",
      spreadsheetText(organization.code),
      "조직",
      spreadsheetText(organization.name),
    ],
    ["은행 이체 전 확인 자료", "금액 단위 / 원"],
    [],
    [
      "확정 인원",
      "지급 합계",
      "공제 합계",
      "실지급 합계",
      "전표 미지급급여 합계",
      "차이",
    ],
    [
      totals.count,
      amount(totals.gross),
      amount(totals.deductions),
      amount(totals.net),
      amount(totals.ledgerPayable),
      totals.unmatched,
    ],
    [],
    [
      "사번",
      "사원명",
      "지급 예정일",
      "총지급액",
      "공제액",
      "실지급 예정액",
      "급여 전표 번호",
      "전기일",
      "전표 미지급급여",
      "대사 결과",
    ],
    ...report.rows.map((row) => [
      spreadsheetText(row.employeeNo),
      spreadsheetText(row.employeeName),
      row.payDate,
      amount(row.gross),
      amount(row.deductions),
      amount(row.net),
      row.journalNo,
      row.postingDate,
      row.ledgerPayable === null ? null : amount(row.ledgerPayable),
      "일치",
    ]),
  ];
  expect(sheet.rowCount).toBe(rows.length);
  expect(sheet.columnCount).toBe(10);
  const cells = rows.map((row, i) =>
    Array.from({ length: 10 }, (_, j) => {
      const cell = sheet.getCell(i + 1, j + 1);
      const expected = row[j] ?? null;
      expect(cell.type, cell.address).not.toBe(ExcelJS.ValueType.Formula);
      expect(cell.type, cell.address).toBe(
        expected === null
          ? ExcelJS.ValueType.Null
          : typeof expected === "number"
            ? ExcelJS.ValueType.Number
            : ExcelJS.ValueType.String,
      );
      expect(cell.value, cell.address).toBe(expected);
      return [cell.type, i >= 8 && j === 6 ? stable(cell.value) : cell.value];
    }),
  );
  return { sheet, cells };
}

async function downloadPayrollPayout(c: Client, params: URLSearchParams) {
  const response = await get(c, "/content", params);
  const { month: selected, version } = payrollPayoutDownload.parse(
    Object.fromEntries(params),
  );
  expect(response.headers).toMatchObject({
    "content-type": payrollPayoutWorkbookType,
    "content-disposition":
      'attachment; filename="payroll-reconciliation-' + selected + '.xlsx"',
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  const report = await expectedReport(selected);
  expect(version).toBe(report.version);
  expect(versions.has(report.version)).toBe(true);
  const raw = "raw" in response ? response.raw : undefined;
  if (!Buffer.isBuffer(raw)) throw Error("XLSX 응답 원문 누락");
  const { sheet, cells } = await inspectSheet(raw, report);
  record("/content", params, response, { sheet: sheet.name, cells });
  return sheet;
}

async function lockedDownload(c: Client, params: URLSearchParams) {
  const lock = await db.connect();
  try {
    await lock.query("begin");
    const {
      rows: [{ pid }],
    } = await lock.query(
      "select pg_backend_pid() as pid,pg_advisory_xact_lock(hashtextextended($1,0))",
      ["finance.period:" + Object.fromEntries(params).month],
    );
    const result = downloadPayrollPayout(c, params);
    await expect
      .poll(
        async () =>
          (
            await db.query(
              "select exists(select from pg_stat_activity where $1::int=any(pg_blocking_pids(pid))) as waiting",
              [pid],
            )
          ).rows[0].waiting,
        { timeout: 3000 },
      )
      .toBe(true);
    return result;
  } finally {
    await lock.query("rollback");
    lock.release();
  }
}

const events = async (actor: string, action: string) =>
  (
    await db.query(
      "select outcome,subject_ids from audit_events where actor_id=$1 and action=$2 order by occurred_at,id",
      [actor, action],
    )
  ).rows;
const exportOp = "payroll.payout.export";
it("잘못된 조회 조건과 다운로드 버전을 구분하고 인증을 먼저 검사한다", async () => {
  const unknown = api.anonymous();
  const invalid = new URLSearchParams({ orgId: "bad", month: "bad" });
  for (const path of ["", "/content"])
    await expect(get(unknown, path, invalid)).rejects.toMatchObject({
      status: 401,
      code: "UNAUTHENTICATED",
    });
  await expect(
    readPayrollPayout(manager.client, invalid),
  ).rejects.toMatchObject({
    status: 422,
    code: "VALIDATION",
    message: "급여 귀속월과 조직을 확인하세요.",
  });
  await expect(
    readPayrollPayout(
      manager.client,
      new URLSearchParams({ orgId, month, page: "1001" }),
    ),
  ).rejects.toMatchObject({ status: 422, code: "VALIDATION" });
  await expect(
    downloadPayrollPayout(manager.client, filter),
  ).rejects.toMatchObject({
    status: 422,
    code: "VALIDATION",
    message: "지급 대사 내역을 먼저 조회하세요.",
  });
  expect(await events(manager.actorId, exportOp)).toEqual([]);
});

it("확정 급여와 전표를 대조하고 귀속 조직 및 출력 권한과 재조회 버전을 검사한다", async () => {
  const owner = manager.client,
    other = outsider.client,
    self = employeeActor.client;
  const employeeNo = a.employeeNo;
  await expect(readPayrollPayout(self, filter)).rejects.toMatchObject({
    status: 403,
  });
  await expect(readPayrollPayout(other, filter)).rejects.toMatchObject({
    status: 403,
  });
  const empty = await readPayrollPayout(owner, filter);
  expect(empty).toMatchObject({
    totals: { count: 0, net: "0" },
    mayDownload: false,
  });
  await expect(
    downloadPayrollPayout(
      owner,
      new URLSearchParams({ orgId, month, version: empty.version }),
    ),
  ).rejects.toMatchObject({ code: "PAYOUT_EMPTY" });
  await writePayroll(owner, {
    action: "saveItem",
    employeeNo,
    requestId: randomUUID(),
    rowVersion: null,
    code: "PAYOUT_TAX",
    name: "가상 공제",
    kind: "statutoryDeduction",
    enabled: true,
  });

  async function calculate(
    person: { employeeNo: string },
    ctx = owner,
    withDeduction = false,
  ) {
    return writePayroll(ctx, {
      action: "calculate",
      requestId: randomUUID(),
      employeeNo: person.employeeNo,
      month,
      rowVersion: null,
      payDate: "2025-11-25",
      statutoryVerification: "가상 외부 확인",
      amounts: withDeduction
        ? [{ code: "PAYOUT_TAX", amount: "50000", reason: "가상 납부명세" }]
        : [],
    });
  }
  async function finalize(person: { employeeNo: string }, ctx = owner) {
    return writePayroll(ctx, {
      action: "finalize",
      requestId: randomUUID(),
      employeeNo: person.employeeNo,
      month,
      rowVersion: 1,
      reviewed: true,
    });
  }

  const first = await calculate(a, owner, true);
  const second = await calculate(b);
  await calculate(draft);
  await calculate(foreign, other);
  await finalize(foreign, other);
  await finalize(a);
  const earlier = await readPayrollPayout(owner, filter);
  expect(earlier).toMatchObject({
    mayDownload: true,
    totals: {
      count: 1,
      net: "2950000",
      ledgerPayable: "2950000",
      unmatched: 0,
    },
    rows: [
      {
        employeeNo: a.employeeNo,
        employeeName: a.name,
        net: "2950000",
        ledgerPayable: "2950000",
        journalNo: expect.stringMatching(/^JV-/),
        postingDate: "2025-11-30",
        reconciliation: "matched",
      },
    ],
  });

  await finalize(b);
  await db.query("update employees set org_id=$1 where id=$2 and org_id=$3", [
    otherOrg,
    a.id,
    orgId,
  ]);
  const obsolete = new URLSearchParams({
    orgId,
    month,
    version: earlier.version,
  });
  await expect(downloadPayrollPayout(owner, obsolete)).rejects.toMatchObject({
    code: "PAYOUT_CHANGED",
  });
  const current = await readPayrollPayout(owner, filter);
  expect(current.rows.map((row) => row.employeeNo)).toEqual([
    a.employeeNo,
    b.employeeNo,
  ]);
  expect(current.totals).toMatchObject({
    count: 2,
    net: "5950000",
    ledgerPayable: "5950000",
  });
  const currentParams = new URLSearchParams({
    orgId,
    month,
    version: current.version,
  });
  await expect(
    downloadPayrollPayout(other, currentParams),
  ).rejects.toMatchObject({ status: 403 });
  // 같은 세션이 조회한 다음 실제 관리 권한을 회수한다.
  expect(await readPayrollPayout(revoked.client, filter)).toEqual(current);
  expect(
    (
      await db.query(
        "update app_users set role_code='ORG_MANAGER',authz_version=authz_version+1 where id=$1 and org_id=$2",
        [revoked.actorId, orgId],
      )
    ).rowCount,
  ).toBe(1);
  await expect(
    downloadPayrollPayout(revoked.client, currentParams),
  ).rejects.toMatchObject({ status: 403, code: "FORBIDDEN" });
  await expect(readPayrollPayout(revoked.client, filter)).rejects.toMatchObject(
    { status: 403, code: "FORBIDDEN" },
  );
  await expect(
    downloadPayrollPayout(self, currentParams),
  ).rejects.toMatchObject({ status: 403 });

  const sheet = await lockedDownload(owner, currentParams);
  expect(sheet.getCell("D2").value).toBe("'=APIPAYOUT");
  expect(sheet.getCell("F2").value).toBe("'+급여 지급 대사 검사 조직");
  expect(sheet.getCell("D6").value).toBe(5950000);
  expect(sheet.getCell("A9").value).toBe(a.employeeNo);
  // 사원명 "=1+1"은 수식으로 해석되지 않도록 작은따옴표를 붙여 저장한다.
  expect(sheet.getCell("B9").value).toBe("'=1+1");
  expect(sheet.getCell("F9").value).toBe(2950000);
  expect(sheet.getCell("G9").value).toBe(current.rows[0].journalNo);
  expect(sheet.getCell("I10").value).toBe(3000000);
  const report = await expectedReport(month);
  const audit = await events(manager.actorId, exportOp);
  expect(audit.map((row) => row.outcome)).toEqual([
    "FAILED",
    "FAILED",
    "SUCCESS",
  ]);
  expect(audit[2].subject_ids).toEqual([orgId, ...report.ids]);
  expect(report.ids[0]).toBe(first.id);
  for (const user of [outsider, revoked, employeeActor]) {
    expect(
      (await events(user.actorId, exportOp)).map((row) => row.outcome),
    ).toEqual(["DENIED"]);
  }
  // 합계와 계정은 유지하고 기본급 중 100원만 앞에 0을 붙여 금액 형식 검사를 분리한다.
  const target = [second.id, b.id, orgId, month];
  const {
    rows: [{ amounts }],
  } = await db.query<Pick<PayrollSnapshot, "amounts">>(
    `select snapshot->'amounts' as amounts from payroll_runs
     where id=$1 and employee_id=$2 and org_id=$3 and month=$4 and finalized_at is not null`,
    target,
  );
  expect(amounts[0]).toMatchObject({ kind: "earning", amount: "3000000" });
  const malformed = [
    { ...amounts[0], amount: "0100" },
    { ...amounts[0], code: "PAYOUT_REST", amount: "2999900" },
    ...amounts.slice(1),
  ];
  const replaceAmounts = async (
    before: PayrollSnapshot["amounts"],
    after: PayrollSnapshot["amounts"],
  ) => {
    const changed = await db.query(
      `update payroll_runs set snapshot=jsonb_set(snapshot,'{amounts}',$6::jsonb,false)
       where id=$1 and employee_id=$2 and org_id=$3 and month=$4 and finalized_at is not null
       and snapshot->'amounts'=$5::jsonb`,
      [...target, JSON.stringify(before), JSON.stringify(after)],
    );
    expect(changed.rowCount).toBe(1);
  };
  await replaceAmounts(amounts, malformed);
  try {
    const invalidAmount = {
      status: 422,
      code: "VALIDATION",
      message: "급여 지급/공제 합계와 실지급액을 확인하세요.",
    };
    await expect(get(owner, "", filter)).rejects.toMatchObject(invalidAmount);
    await expect(get(owner, "/content", currentParams)).rejects.toMatchObject(
      invalidAmount,
    );
  } finally {
    await replaceAmounts(malformed, amounts);
  }
  expect(await readPayrollPayout(owner, filter)).toEqual(current);
  const cash = await accountId("1010");
  await db.query(
    "insert into finance_ledger_entries(journal_id,ordinal,account_id,debit,credit) values ($1,9,$2,1,0)",
    [first.id, cash],
  );
  const discrepancy = await readPayrollPayout(owner, filter);
  expect(discrepancy).toMatchObject({
    mayDownload: false,
    totals: { unmatched: 1 },
    rows: [{ reconciliation: "mismatch" }, { reconciliation: "matched" }],
  });
  await expect(
    downloadPayrollPayout(
      owner,
      new URLSearchParams({ orgId, month, version: discrepancy.version }),
    ),
  ).rejects.toMatchObject({ status: 409, code: "PAYOUT_NOT_RECONCILED" });
  expect(
    (await events(manager.actorId, exportOp)).map((r) => r.outcome),
  ).toEqual(["FAILED", "FAILED", "SUCCESS", "FAILED", "FAILED"]);
  await db.query("update finance_journals set posted_at=null where id=$1", [
    first.id,
  ]);
  const unposted = await readPayrollPayout(owner, filter);
  expect(unposted.rows[0]).toMatchObject({
    ledgerPayable: null,
    reconciliation: "unposted",
  });
  expect(unposted.mayDownload).toBe(false);
});

it("25명씩 조회하고 전표 단위와 합계 정밀도를 구분해 전체 26명을 출력한다", async () => {
  const value = "123456789012345";
  const debit = await accountId("5100"),
    credit = await accountId("2200");
  const lines = [
    { accountId: debit, debit: value, credit: "0" },
    { accountId: credit, debit: "0", credit: value },
  ];
  const runs = extra.map((person) => ({
    id: randomUUID(),
    employee_id: person.id,
    snapshot: {
      employeeNo: person.employeeNo,
      employeeName: person.name,
      payDate: bulkMonth + "-25",
      gross: value,
      deductions: "0",
      net: value,
      statutoryVerification: "가상 대사",
      amounts: [
        {
          code: "BASE",
          kind: "earning",
          name: "기본급",
          reason: "검사 자료",
          amount: value,
        },
      ],
      attendance: {
        version: "b".repeat(64),
        closedAt: "2025-10-31T00:00:00.000Z",
        plannedMinutes: 0,
        workedMinutes: 0,
      },
      benefits: [],
    } satisfies PayrollSnapshot,
  }));
  await db.query(
    `with runs as (
     insert into payroll_runs(id,org_id,employee_id,month,snapshot,finalized_at,row_version)
     select id,$2,employee_id,$3,snapshot,now(),2 from jsonb_to_recordset($1::jsonb) as r(id uuid,employee_id uuid,snapshot jsonb)
     returning id
   ), journals as (
     insert into finance_journals(id,posting_date,description,lines,posted_at)
     select id,$4,'합성 지급 대사',$5,now() from runs returning id
   ) insert into finance_ledger_entries(journal_id,ordinal,account_id,debit,credit)
     select j.id,l.* from journals j cross join (values(1,$6::uuid,$8::numeric,0),(2,$7::uuid,0,$8::numeric)) l`,
    [
      JSON.stringify(runs),
      orgId,
      bulkMonth,
      bulkMonth + "-31",
      JSON.stringify(lines),
      debit,
      credit,
      value,
    ],
  );
  const c = manager.client;
  const query = (page: string) =>
    new URLSearchParams({ orgId, month: bulkMonth, page });
  const first = await readPayrollPayout(c, query("1"));
  const last = await readPayrollPayout(c, query("2"));
  const beyond = await readPayrollPayout(c, query("3"));
  expect(first.hasNext).toBe(true);
  expect(first.rows).toHaveLength(25);
  expect(last.hasNext).toBe(false);
  expect(last.rows).toHaveLength(1);
  expect(beyond.rows).toEqual([]);
  expect(first.version).toBe(last.version);
  expect(first.totals).toEqual(last.totals);
  expect(first.totals).toMatchObject({
    count: 26,
    net: String(BigInt(value) * 26n),
    unmatched: 0,
  });
  const { ids, rows } = await expectedReport(bulkMonth);
  expect([...first.rows, ...last.rows]).toEqual(rows);
  const readAudit = await events(manager.actorId, "payroll.payout.read");
  expect(readAudit.slice(-3).map((r) => r.subject_ids)).toEqual([
    [orgId, ...ids.slice(0, 25)],
    [orgId, ...ids.slice(25)],
    [orgId],
  ]);
  // 중복 귀속월은 검증된 마지막 값이 파일명과 실제 시트에 모두 반영되어야 한다.
  const download = new URLSearchParams({ orgId, month });
  download.append("month", bulkMonth);
  download.set("version", last.version);
  const sheet = await downloadPayrollPayout(c, download);
  expect(sheet.getCell("B2").value).toBe(bulkMonth);
  expect(sheet.rowCount).toBe(34);
  expect(sheet.getCell("D6").value).toBe(first.totals.net);
  expect(sheet.getCell("D9").value).toBe(Number(value));
  const escaped = rows.findIndex((row) => row.employeeNo === "@E1") + 9;
  expect(sheet.getCell(escaped, 1).value).toBe("'@E1");
  expect(sheet.getCell(escaped, 2).value).toBe(
    '\'=HYPERLINK("https://example.invalid")',
  );
  expect((await events(manager.actorId, exportOp)).at(-1)).toEqual({
    outcome: "SUCCESS",
    subject_ids: [orgId, ...ids],
  });
});
