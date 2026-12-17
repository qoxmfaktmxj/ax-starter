import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  completeTrainingTarget,
  publishTrainingRequirement,
  type RequiredTrainingView,
} from "../../packages/contracts/required-training";
import { shiftDay } from "../../packages/core/day-work";
import { api, type Client, db, RawBody } from "./harness";
import {
  cleanupCourses,
  conflict,
  denied,
  expectTrainingCommand,
  hrId,
  invalid,
  missing,
  pinEducationCourse,
  readTraining,
  request,
  reused,
  saved,
  saveTrainingCourse,
  saveTrainingOffering,
  training,
} from "./training-fixtures";

const org = randomUUID(),
  foreignOrg = randomUUID();
const member = randomUUID(),
  peer = randomUUID(),
  visitor = randomUUID(),
  manager = randomUUID(),
  lateHire = randomUUID(),
  onLeave = randomUUID(),
  retired = randomUUID(),
  deleted = randomUUID();
const people = [
  member,
  peer,
  visitor,
  manager,
  lateHire,
  onLeave,
  retired,
  deleted,
];
const roles = [
  ["member", member, "PURCHASE_REQUESTER", "SELF"],
  ["peer", peer, "PURCHASE_REQUESTER", "SELF"],
  ["visitor", visitor, "PURCHASE_REQUESTER", "SELF"],
  ["manager", manager, "ORG_MANAGER", "ORG"],
  ["admin", undefined, "HR_ADMIN", "ALL"],
] as const;
const clients = {} as Record<(typeof roles)[number][0], Client>;
let hr: Client;
const actors: string[] = [];
const courses: string[] = [];
const drafts: string[] = [];
const approvals: string[] = [];
const createdStaff: string[] = [];
let createdOrgs = false;
const commandIds: string[] = [];
function key() {
  const value = randomUUID();
  commandIds.push(value);
  return value;
}
const prefix = "APIMAND56";
const courseCode = prefix + "-MAND",
  lateCode = prefix + "-LATE",
  classCode = prefix + "-C";
const adapter = "TR560000000000000002";
const names = roles.map(([key]) => "api-required-" + key);
const numbers = people.map((_, index) => prefix + "-" + index);
const requirements = training + "/requirements",
  completions = training + "/completions";
beforeAll(async () => {
  const { rows } = await db.query(
    `select 'organizations' as occupied from organizations where code=any($1)
    union all select 'employees' from employees where employee_no=any($2)
    union all select 'user' from "user" where username=any($3) or email=any($4)
    union all select 'app_users' from app_users where issuer='local-password' and subject=any($3)
    union all select 'training_courses' from training_courses where code=any($5)
    union all select 'education_courses' from education_courses where code in ($6,$7) or id=$7`,
    [
      [prefix + "-A", prefix + "-B"],
      numbers,
      names,
      names.map((name) => name + "@password.example.invalid"),
      [courseCode, lateCode],
      classCode,
      adapter,
    ],
  );
  expect(rows, "이미 사용 중인 필수교육 테스트 키").toEqual([]);
  hr = await api.as("hr-admin");
  await db.query(
    "insert into organizations (id,code,name) values ($1,$2,'필수교육 검사 조직'), ($3,$4,'별도 검사 조직')",
    [org, prefix + "-A", foreignOrg, prefix + "-B"],
  );
  createdOrgs = true;
  for (const [i, id] of people.entries()) {
    await db.query(
      `insert into employees (id,org_id,employee_no,name,hire_date,status,retired_on,deleted_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        id,
        id === visitor ? foreignOrg : org,
        numbers[i],
        "검사 사원 " + i,
        id === lateHire ? "2099-01-01" : "2020-01-01",
        id === onLeave ? "LEAVE" : id === retired ? "RETIRED" : "ACTIVE",
        id === retired ? "2024-01-01" : null,
        id === deleted ? new Date() : null,
      ],
    );
    createdStaff.push(id);
  }
  for (const [i, [roleName, employeeId, role, dataScope]] of roles.entries()) {
    clients[roleName] = await api.createUser({
      username: names[i],
      role,
      dataScope,
      employeeId,
      orgId: employeeId === visitor ? foreignOrg : org,
    });
    const account = await db.query(
      "select id from app_users where issuer='local-password' and subject=$1",
      [names[i]],
    );
    actors.push(account.rows[0].id);
  }
});

afterAll(async () => {
  if (!createdOrgs) return;
  await db.query(
    "delete from education_submissions where approval_id=any($1)",
    [approvals],
  );
  await db.query("delete from approval_requests where id=any($1)", [approvals]);
  await db.query("delete from education_drafts where id=any($1)", [drafts]);
  await db.query(
    "delete from training_targets where requirement_id in (select id from training_requirements where course_id=any($1))",
    [courses],
  );
  await db.query("delete from training_requirements where course_id=any($1)", [
    courses,
  ]);
  await cleanupCourses(courses);
  await db.query(
    "delete from command_results where actor_id=any($1) or (actor_id=$2 and idempotency_key=any($3))",
    [actors, hrId, commandIds],
  );
  await api.cleanup();
  await db.query("delete from employees where id=any($1)", [createdStaff]);
  await db.query("delete from organizations where id=any($1)", [
    [org, foreignOrg],
  ]);
});

async function read(client: Client, id?: string, page?: string) {
  const params = new URLSearchParams();
  if (id) params.set("rule", id);
  if (page) params.set("page", page);
  const raw = await request(
    client,
    requirements + (params.size ? "?" + params : ""),
  );
  z.strictObject({
    organizations: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
    rules: z.array(
      z.strictObject({
        id: z.uuid(),
        courseName: z.string(),
        orgName: z.string(),
        dueOn: z.iso.date(),
      }),
    ),
    selectedId: z.uuid().nullable(),
    targets: z.array(
      z.strictObject({
        id: z.uuid(),
        employeeNo: z.string(),
        employeeName: z.string(),
        completedOn: z.iso.date().nullable(),
        evidence: z.string().nullable(),
      }),
    ),
    total: z.number().int(),
    completed: z.number().int(),
    today: z.iso.date(),
  }).parse(raw);
  return raw as RequiredTrainingView;
}
async function createCourse(code: string, name: string) {
  const { id } = await saveTrainingCourse(hr, {
    requestId: key(),
    id: null,
    rowVersion: null,
    code,
    name,
    active: true,
  });
  courses.push(id);
  return id;
}
const assign = async (client: Client, body: unknown) =>
  saved
    .extend({ assigned: z.number().int() })
    .parse(await request(client, requirements, body));
const complete = async (client: Client, body: unknown) =>
  saved.parse(await request(client, completions, body));

it("배정과 수료는 출처, JSON, 로그인, 입력 형식을 권한보다 먼저 검증한다", async () => {
  const anon = api.anonymous();
  for (const path of [requirements, completions]) {
    await expect(
      request(
        anon,
        path,
        {},
        { origin: "https://invalid.example", "content-type": "text/plain" },
      ),
    ).rejects.toMatchObject(denied);
    await expect(
      request(anon, path, {}, { "content-type": "text/plain" }),
    ).rejects.toMatchObject({ ...invalid, message: "JSON 요청이 필요합니다" });
    await expect(request(anon, path, {})).rejects.toMatchObject({
      status: 401,
    });
  }
  await expect(request(anon, requirements)).rejects.toMatchObject({
    status: 401,
  });
  await expect(read(clients.member, undefined, "0")).rejects.toMatchObject({
    ...invalid,
    message: "교육 기준과 페이지를 확인하세요.",
  });
  await expect(assign(clients.member, new RawBody("{"))).rejects.toMatchObject({
    ...invalid,
    message: "과정, 대상 조직과 이수 기한을 확인하세요.",
  });
  await expect(complete(clients.member, {})).rejects.toMatchObject({
    ...invalid,
    message: "이수일과 수료 근거를 확인하세요.",
  });
  await expect(read(clients.member)).resolves.toMatchObject({
    organizations: [],
    selectedId: null,
    rules: [],
    targets: [],
    total: 0,
    completed: 0,
  });
});

// 배정과 수료에는 optional, default, 중첩 객체와 배열이 없다. 수료 근거만 trim한다.
it("배정 시점의 재직 명단을 고정하고 본인에게만 승인 이력과 수료 근거를 제공한다", async () => {
  const applicant = clients.member;
  const name = "합성 필수교육";
  const courseId = await createCourse(courseCode, name);
  const { today } = await read(hr);
  const input = { requestId: key(), orgId: org, courseId, dueOn: today };
  await expect(assign(clients.manager, input)).rejects.toMatchObject(denied);
  await expect(assign(applicant, input)).rejects.toMatchObject(denied);
  await expect(
    assign(hr, { ...input, dueOn: shiftDay(today, -1) }),
  ).rejects.toMatchObject(invalid);
  const assigned = await assign(hr, input);
  expect(assigned.assigned).toBe(3);
  await expect(assign(hr, input)).resolves.toEqual(assigned);
  await expect(
    assign(hr, { ...input, dueOn: shiftDay(today, 1) }),
  ).rejects.toMatchObject(reused);
  const concurrent = await Promise.allSettled(
    [hr, clients.admin].map((client) =>
      assign(client, { ...input, requestId: key() }),
    ),
  );
  for (const result of concurrent)
    expect(result).toMatchObject({
      status: "rejected",
      reason: {
        ...conflict,
        message: "같은 연도와 조직에 이미 배정한 과정입니다.",
      },
    });
  await expectTrainingCommand(
    "training.requirement.assign",
    publishTrainingRequirement.parse(input),
    assigned,
    ["courseId", "orgId", "dueOn", "employeeId"],
  );
  const stored = await db.query(
    "select employee_id from training_targets where requirement_id=$1",
    [assigned.id],
  );
  expect(stored.rows.map((row) => row.employee_id).sort()).toEqual(
    [member, peer, manager].sort(),
  );
  const overview = await read(hr, assigned.id);
  expect(overview).toMatchObject({
    selectedId: assigned.id,
    total: 3,
    completed: 0,
  });
  expect(overview.rules).toContainEqual(
    expect.objectContaining({ id: assigned.id, dueOn: today }),
  );
  await expect(read(hr, assigned.id, "2")).resolves.toMatchObject({
    total: 3,
    completed: 0,
    targets: [],
  });
  const self = await read(applicant, assigned.id);
  expect(self).toMatchObject({
    total: 1,
    completed: 0,
    organizations: [],
    targets: [{ employeeNo: numbers[0], completedOn: null }],
  });
  await expect(read(clients.peer, assigned.id)).resolves.toMatchObject({
    targets: [{ employeeNo: numbers[1], completedOn: null }],
  });
  await expect(read(clients.visitor, assigned.id)).rejects.toMatchObject(
    missing,
  );

  const targetId = self.targets[0].id;
  const offering = await saveTrainingOffering(hr, {
    requestId: key(),
    id: null,
    rowVersion: null,
    courseId,
    code: classCode,
    enrollFrom: today,
    enrollThrough: today,
    startsOn: today,
    endsOn: today,
    capacity: 10,
    open: true,
  });
  await pinEducationCourse(offering.id, courseId, classCode, name, adapter);
  const draft = await db.query(
    "insert into education_drafts(owner_id,course_id,reason) values ($1,$2,'합성 승인된 수강 신청') returning id",
    [actors[0], adapter],
  );
  drafts.push(draft.rows[0].id);
  const approval = await db.query(
    `insert into approval_requests(kind,title,owner_id,employee_id,org_id,organization,applicant,status,closed_at)
       values ('education',$1,$2,$3,$4,'필수교육 검사 조직','검사 사원 0','APPROVED',now()) returning id`,
    [classCode, actors[0], member, org],
  );
  const approvalId = approval.rows[0].id;
  approvals.push(approvalId);
  await db.query(
    `insert into education_submissions (approval_id,draft_id,course_id,course_code,course_name,reason)
    values ($1,$2,$3,$4,$5,'합성 승인된 수강 신청')`,
    [approvalId, draft.rows[0].id, adapter, classCode, name],
  );
  const before = await readTraining(applicant);
  expect(before.history).toMatchObject([
    { id: approvalId, courseCode: classCode },
  ]);
  expect(before.offerings.find((row) => row.id === offering.id)).toMatchObject({
    educationCourseId: adapter,
    reserved: 1,
  });
  expect((await read(applicant, assigned.id)).completed).toBe(0);

  const completion = {
    requestId: key(),
    targetId,
    completedOn: today,
    evidence: "합성 이수증 A-01",
  };
  await expect(complete(clients.manager, completion)).rejects.toMatchObject(
    denied,
  );
  await expect(complete(applicant, completion)).rejects.toMatchObject(denied);
  await expect(
    complete(hr, { ...completion, targetId: randomUUID() }),
  ).rejects.toMatchObject(missing);
  for (const bad of [
    { evidence: "  " },
    { completedOn: shiftDay(today, -1) },
    { completedOn: shiftDay(today, 1) },
  ]) {
    await expect(complete(hr, { ...completion, ...bad })).rejects.toMatchObject(
      invalid,
    );
  }
  await expect(complete(hr, completion)).resolves.toEqual({ id: targetId });
  await expect(
    complete(hr, { ...completion, evidence: "  " + completion.evidence + " " }),
  ).resolves.toEqual({ id: targetId });
  await expect(
    complete(hr, { ...completion, evidence: "다른 근거" }),
  ).rejects.toMatchObject(reused);
  await expect(
    complete(hr, { ...completion, requestId: key(), evidence: "다른 근거" }),
  ).rejects.toMatchObject(conflict);
  await expectTrainingCommand(
    "training.target.complete",
    completeTrainingTarget.parse(completion),
    { id: targetId },
    ["completedOn", "evidence", "recordedBy"],
  );
  const target = await db.query(
    "select recorded_by from training_targets where id=$1",
    [targetId],
  );
  expect(target.rows).toEqual([{ recorded_by: hrId }]);
  await expect(read(applicant, assigned.id)).resolves.toMatchObject({
    completed: 1,
    targets: [
      { id: targetId, completedOn: today, evidence: completion.evidence },
    ],
  });
  expect((await read(clients.peer, assigned.id)).completed).toBe(0);
  expect((await readTraining(applicant)).history).toEqual(before.history);
});

it("기한을 지나 확인된 실제 이수일과 원본 수료 근거를 보존한다", async () => {
  const { today } = await read(hr);
  const dueOn = shiftDay(today, -1);
  const courseId = await createCourse(lateCode, "합성 기한 경과 교육");
  const rule = await db.query(
    "insert into training_requirements(org_id,course_id,due_on,assigned_on,year) values ($1,$2,$3,$4,$5) returning id",
    [org, courseId, dueOn, shiftDay(dueOn, -1), Number(dueOn.slice(0, 4))],
  );
  const requirementId = rule.rows[0].id;
  const target = await db.query(
    "insert into training_targets(requirement_id,employee_id) values ($1,$2) returning id",
    [requirementId, member],
  );
  const completion = {
    requestId: key(),
    targetId: target.rows[0].id,
    completedOn: today,
    evidence: "기한 경과 후 수료증",
  };
  await complete(hr, completion);
  const self = await read(clients.member, requirementId);
  expect(self.rules).toContainEqual(
    expect.objectContaining({ id: requirementId, dueOn }),
  );
  expect(self.targets).toMatchObject([
    {
      id: completion.targetId,
      completedOn: today,
      evidence: completion.evidence,
    },
  ]);
});
