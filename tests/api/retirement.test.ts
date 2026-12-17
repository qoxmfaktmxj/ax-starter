import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  retirementCommand,
  retirementQuery,
} from "../../packages/contracts/retirement";
import { api, db, expectUpstream } from "./harness";
import { changeWork, readWork, timeRequest } from "./time-fixtures";
import { payrollRequest } from "./fixtures/payroll";
import {
  changeRetirement,
  getRetirement,
  expectRetirement,
  RetireFixture,
  retirementPath,
  retirementReused,
  severancePath,
  type User,
} from "./fixtures/retirement";

const f = new RetireFixture("APIRET");
const adminId = randomUUID(),
  targetId = randomUUID();
const employeeNo = f.code + "B",
  day = "2024-02-13";
let hr: User, member: User, alt: User;
const stale = { status: 409, code: "RETIREMENT_CONFLICT" };
const denied = {
  status: 403,
  code: "FORBIDDEN",
  message: "퇴직을 관리할 권한이 없습니다.",
};
beforeAll(async () => {
  expect(
    (
      await db.query("select code from retirement_items where code=$1", [
        f.code,
      ])
    ).rows,
  ).toEqual([]);
  await f.setup();
  await f.employee(adminId, "A");
  await f.employee(targetId, "B");
  hr = await f.actor("hr", "HR_ADMIN", "ALL", adminId);
  member = await f.actor("member", "ORG_MANAGER", "ORG", targetId);
  alt = await f.actor("alt", "ORG_MANAGER", "ORG", targetId);
});
afterAll(() => f.cleanup());

it.each([retirementPath, severancePath])(
  "%s 출처와 형식, 인증을 순서대로 검사한다",
  async (path) => {
    const c =
      process.env.AX_RECORD_SIDE === "rust" ? api.via("rust") : api.anonymous();
    await expect(
      payrollRequest(
        c,
        path,
        {},
        {
          origin: "https://other.example.invalid",
          "content-type": "text/plain",
        },
      ),
    ).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
      message: "허용되지 않은 요청 출처입니다",
    });
    await expect(
      payrollRequest(c, path, {}, { "content-type": "text/plain" }),
    ).rejects.toMatchObject({
      status: 422,
      code: "VALIDATION",
      message: "JSON 요청이 필요합니다",
    });
    for (const body of [undefined, {}])
      await expect(payrollRequest(c, path, body)).rejects.toMatchObject({
        status: 401,
        code: "UNAUTHENTICATED",
      });
  },
);

it("퇴직 조회와 명령의 오류 경로 및 거절 감사를 검증한다", async () => {
  const query = { employee: "가".repeat(81), caseId: "bad", page: 0 };
  const invalid = {
    action: "createItem",
    requestId: randomUUID(),
    title: "  ",
    code: "*",
    required: null,
    extra: true,
  };
  for (const [schema, body, call] of [
    [
      retirementQuery,
      { ...query, page: "0" },
      () => getRetirement(hr.client, query),
    ],
    [retirementCommand, invalid, () => changeRetirement(hr.client, invalid)],
  ] as const) {
    const error = schema.safeParse(body).error!;
    await expect(call()).rejects.toMatchObject({
      status: 422,
      code: "VALIDATION",
      details: error.flatten(),
      issues: error.issues.map(({ path, message }) => ({ path, message })),
    });
  }
  await expect(
    getRetirement(hr.client, { caseId: randomUUID() }),
  ).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
  await expect(getRetirement(member.client)).rejects.toMatchObject(denied);
  const badCase = {
    action: "createCase",
    requestId: randomUUID(),
    employeeId: targetId,
    date: "2019-12-31",
    reason: "입사일 전",
  };
  await expect(changeRetirement(member.client, badCase)).rejects.toMatchObject(
    denied,
  );
  await expect(changeRetirement(hr.client, badCase)).rejects.toMatchObject({
    status: 422,
    code: "VALIDATION",
    message: "퇴직 대상의 재직 상태와 입사일을 확인하세요.",
  });
  expect(
    (
      await db.query(
        "select outcome from audit_events where actor_id=$1 and action='retirement.createCase'",
        [member.actorId],
      )
    ).rows,
  ).toEqual([{ outcome: "DENIED" }]);
  expect(
    (
      await db.query("select id from retirement_cases where employee_id=$1", [
        targetId,
      ])
    ).rows,
  ).toEqual([]);
});

// 다섯 쓰기에는 optional, default, 배열이 없다. 코드 대문자화와 공백 제거 후의 입력을 공통 retirement.change 키에 저장한다.
it("필수 점검과 본인 보호, 책임자 재지정 및 퇴직에 따른 연결 계정 권한 변경을 검증한다", async () => {
  const admin = hr.client;
  const send = (body: object) =>
    changeRetirement(admin, { requestId: randomUUID(), ...body });
  async function once(body: object, change: object, subjects: string[] = []) {
    const input = { requestId: randomUUID(), ...body };
    const result = await changeRetirement(admin, input);
    expect(
      await changeRetirement(admin, retirementCommand.parse(input)),
    ).toEqual(result);
    await expect(
      changeRetirement(admin, { ...input, ...change }),
    ).rejects.toMatchObject(retirementReused);
    await expectRetirement(hr.actorId, input, result, [result.id, ...subjects]);
    return result;
  }
  const item = {
    action: "createItem",
    code: " apiret ",
    title: " 지급 자산 회수 ",
    required: true,
  };
  const { id: itemId } = await once(item, { required: false });
  await expect(send(item)).rejects.toMatchObject({
    ...stale,
    message: "이미 등록된 체크리스트 코드입니다.",
  });
  expect(
    await getRetirement(admin, { employee: " " + employeeNo + " " }),
  ).toMatchObject({
    items: expect.arrayContaining([
      { id: itemId, code: f.code, title: "지급 자산 회수", required: true },
    ]),
    employees: [{ id: targetId, employeeNo }],
  });
  await changeWork(admin, {
    type: "assign",
    id: randomUUID(),
    employeeNo,
    plan: {
      from: "2024-02-12",
      to: "2024-02-16",
      weekdays: [1, 2, 3, 4, 5],
      start: "09:00",
      end: "18:00",
      breakStart: "12:00",
      breakEnd: "13:00",
    },
  });
  const create = {
    action: "createCase",
    employeeId: targetId,
    date: day,
    reason: " 가상 퇴직 ",
  };
  const { id: caseId } = await once(create, { reason: "다른 사유" }, [
    targetId,
  ]);
  await expect(send(create)).rejects.toMatchObject(stale);
  await expect(
    send({ action: "confirm", caseId, rowVersion: 1 }),
  ).rejects.toMatchObject({
    ...stale,
    message: "모든 필수 체크리스트를 완료하세요.",
  });
  const complete = async (id: string, employee: string) => {
    const selected = (await getRetirement(admin, { caseId: id })).selected!;
    let version = selected.rowVersion;
    for (const check of selected.items.filter((i) => i.required)) {
      await once(
        {
          action: "checkItem",
          caseId: id,
          itemId: check.id,
          rowVersion: version,
          checked: true,
        },
        { checked: false },
        [employee, check.id],
      );
      version++;
    }
    return version;
  };
  const rowVersion = await complete(caseId, targetId);
  const confirm = { action: "confirm", caseId, rowVersion };
  await expect(send({ ...confirm, rowVersion: 1 })).rejects.toMatchObject({
    ...stale,
    message: "퇴직 처리 건이 변경되었습니다. 다시 조회하세요.",
  });
  await db.query(
    "update organizations set manager_employee_id=$1 where id=$2",
    [targetId, f.org],
  );
  await expect(send(confirm)).rejects.toMatchObject({
    ...stale,
    message: "조직 책임자를 먼저 재배정하거나 해제하세요.",
  });
  await db.query(
    "update organizations set manager_employee_id=null where id=$1",
    [f.org],
  );
  const self = await send({
    ...create,
    employeeId: adminId,
    reason: "자기 계정 검사",
  });
  const selfVersion = await complete(self.id, adminId);
  await expect(
    send({ action: "confirm", caseId: self.id, rowVersion: selfVersion }),
  ).rejects.toMatchObject({
    ...stale,
    message: "퇴직을 확정하는 본인 계정은 비활성화할 수 없습니다.",
  });
  await once(
    { action: "cancel", caseId: self.id, rowVersion: selfVersion },
    { rowVersion: selfVersion + 1 },
    [adminId],
  );
  const detailPath = "/api/employees/" + targetId;
  for (const user of [member, alt])
    expect(await timeRequest(user.client, detailPath)).toMatchObject({
      id: targetId,
      status: "ACTIVE",
    });
  const linked = [member.actorId, alt.actorId].sort();
  expect(
    await once(confirm, { action: "cancel" }, [targetId, ...linked]),
  ).toEqual({ id: caseId });
  for (const user of [member, alt])
    await expect(timeRequest(user.client, detailPath)).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
      message: "활성화된 업무 계정이 아닙니다",
    });
  const accounts = await db.query(
    "select id,active,authz_version,row_version from app_users where employee_id=$1 order by id",
    [targetId],
  );
  expect(accounts.rows).toEqual(
    linked.map((id) => ({ id, active: 0, authz_version: 2, row_version: 2 })),
  );
  const retired = z
    .object({
      status: z.literal("RETIRED"),
      retiredOn: z.literal(day),
      rowVersion: z.literal(2),
    })
    .parse(await timeRequest(admin, detailPath));
  const search = await timeRequest(admin, "/api/employees/query", {
    filters: { status: "RETIRED", employeeNo },
    offset: 0,
    limit: 10,
    sort: [],
  });
  expect(search).toMatchObject({ rows: [{ id: targetId, status: "RETIRED" }] });
  const attempt = await admin.request("POST", "/api/employees/batch", {
    requestId: randomUUID(),
    changes: [
      {
        kind: "update",
        rowId: targetId,
        rowVersion: retired.rowVersion,
        values: { status: "ACTIVE" },
      },
    ],
  });
  expectUpstream(attempt, "/api/employees/batch");
  expect(attempt.status).toBe(422);
  expect(attempt.body).toMatchObject({
    ok: false,
    rowErrors: [
      {
        rowKey: targetId,
        field: "status",
        message: "퇴직 사원 원장은 변경할 수 없습니다.",
      },
    ],
  });
  const history = await getRetirement(admin, { caseId, page: 1 });
  expect(history.selected).toMatchObject({
    status: "CONFIRMED",
    date: day,
    reason: "가상 퇴직",
    rowVersion: rowVersion + 1,
    items: expect.arrayContaining([
      expect.objectContaining({
        id: itemId,
        checkedAt: expect.any(String),
        checkedBy: hr.actorId,
      }),
    ]),
  });
  await expect(
    send({ action: "cancel", caseId, rowVersion: rowVersion + 1 }),
  ).rejects.toMatchObject(stale);
  const work = await readWork(admin, employeeNo, day);
  expect(work.month.find((d) => d.date === day)).toMatchObject({
    scheduled: true,
    planned: 480,
  });
  expect(work.month.find((d) => d.date === "2024-02-14")).toMatchObject({
    scheduled: false,
    planned: 0,
  });
  expect(
    (
      await db.query(
        "select subject_ids from audit_events where actor_id=$1 and action='retirement.confirm' and outcome='SUCCESS'",
        [hr.actorId],
      )
    ).rows,
  ).toEqual([{ subject_ids: [caseId, targetId, ...linked] }]);
});
