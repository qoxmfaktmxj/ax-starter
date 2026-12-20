import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  trainingCourseCommand,
  trainingOfferingCommand,
} from "../../packages/contracts/training";
import { educationRequestSave } from "../../packages/contracts/education-requests";
import {
  decisionCommand,
  submitCommand,
} from "../../packages/contracts/approvals";
import { documentNumber } from "../../packages/core/document-number";
import upstreams from "./upstreams.json";
import { api, type Client, db, expectUpstream, RawBody } from "./harness";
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
  saveTrainingCourse,
  saveTrainingOffering,
  saved,
  training,
} from "./training-fixtures";

const code = "API-TRAIN56";
const adapter = "TR560000000000000001";
const courses: string[] = [];
const drafts: string[] = [];
const commandIds: string[] = [];
function requestId() {
  const id = randomUUID();
  commandIds.push(id);
  return id;
}
let admin: Client, manager: Client, reviewer: Client;
const linkedFile =
  (process.env.AX_RECORD_ROOT ?? "output/api-record") +
  "/" +
  (process.env.AX_RECORD_SIDE ?? "next") +
  "/training-approvals.jsonl";
beforeAll(async () => {
  const { rows } = await db.query(
    `select id::text from training_courses where code=$1
    union all select id from education_courses where id=$2 or code in ($1,$2)`,
    [code, adapter],
  );
  expect(rows, "이미 사용 중인 교육 과정 또는 회차").toEqual([]);
  admin = await api.as("hr-admin");
  manager = await api.as("org-manager");
  reviewer = await api.as("education-reviewer");
  writeFileSync(linkedFile, "");
});
afterAll(async () => {
  const submissions = await db.query(
    "delete from education_submissions where draft_id=any($1) returning approval_id",
    [drafts],
  );
  const approvals = submissions.rows.map((row) => row.approval_id);
  await db.query("delete from approval_steps where request_id=any($1)", [
    approvals,
  ]);
  await db.query("delete from approval_requests where id=any($1)", [approvals]);
  await db.query(
    "delete from education_drafts where id=any($1) and owner_id=$2",
    [drafts, hrId],
  );
  await cleanupCourses(courses);
  await db.query(
    "delete from command_results where idempotency_key=any($1) and actor_id=any($2)",
    [
      commandIds,
      [
        hrId,
        "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        "33333333-3333-4333-8333-333333333333",
      ],
    ],
  );
});

// 교육 신청 검토 토큰은 초안과 결재 정책 ID를 해시하고 접수번호는 DB 순번을 쓴다.
// 이웃 경로의 기록에는 토큰 형식과 해당 초안에 발급한 토큰의 재사용 여부만 남긴다.
const reviewTokens = new Map<string, string>();
async function approval(client: Client, path: string, body?: unknown) {
  const method = body === undefined ? "GET" : "POST";
  const res = await client.request(method, path, body, {}, () => true);
  const submit = path.endsWith("/submit");
  const token =
    submit || path.endsWith("/review")
      ? z
          .object({ reviewToken: submitCommand.shape.reviewToken })
          .safeParse(submit ? body : res.body)
      : undefined;
  const reusedToken = submit
    ? token?.success && token.data.reviewToken === reviewTokens.get(path)
    : undefined;
  appendFileSync(
    linkedFile,
    JSON.stringify(
      {
        method,
        path,
        reviewTokenValid: token?.success,
        reviewTokenReused: reusedToken,
        requestBody: body,
        upstream: res.headers["x-ax-upstream"],
        status: res.status,
        body: res.body,
      },
      (key, value) => (key === "reviewToken" ? undefined : value),
    ) + "\n",
  );
  expectUpstream(res, path);
  if (submit) {
    reviewTokens.delete(path);
    expect(reusedToken).toBe(true);
  }
  if (res.status !== 200) {
    const problem = z
      .strictObject({
        code: z.string(),
        message: z.string(),
        correlationId: z.uuid(),
      })
      .parse(res.body);
    throw Object.assign(new Error(problem.message), problem, {
      status: res.status,
    });
  }
  return res.body;
}
const decisionResult = saved.extend({
  status: z.enum(["PENDING", "APPROVED"]),
  rowVersion: z.number().int(),
  receipt: z.string(),
});
async function prepare() {
  const input = educationRequestSave.parse({
    requestId: requestId(),
    courseId: adapter,
    reason: "합성 교육 신청 사유",
  });
  const draft = saved
    .extend({ rowVersion: z.number().int() })
    .parse(await request(admin, "/api/requests", input));
  drafts.push(draft.id);
  const path = "/api/requests/" + draft.id;
  const review = z
    .strictObject({
      courseId: z.literal(adapter),
      courseCode: z.literal(code),
      courseName: z.literal("합성 교육 과정"),
      reason: z.literal(input.reason),
      rowVersion: z.literal(draft.rowVersion),
      reviewToken: submitCommand.shape.reviewToken,
      steps: z
        .array(z.strictObject({ name: z.string(), label: z.string() }))
        .length(2),
    })
    .parse(await approval(admin, path + "/review"));
  if (
    ((upstreams.routes as Record<string, string>)["/api/requests"] ??
      upstreams.default) === "rust"
  ) {
    const next = await api
      .via("next", admin)
      .request("GET", path + "/review", undefined, {}, () => true);
    expect(next.status).toBe(200);
    const token = z
      .object({ reviewToken: submitCommand.shape.reviewToken })
      .parse(next.body);
    expect(token.reviewToken === review.reviewToken).toBe(true);
  }
  reviewTokens.set(path + "/submit", review.reviewToken);
  return {
    path: path + "/submit",
    input: submitCommand.parse({
      requestId: requestId(),
      rowVersion: review.rowVersion,
      reviewToken: review.reviewToken,
    }),
  };
}
async function catalog() {
  const result = z
    .object({
      courses: z.array(
        z.object({ id: z.string(), available: z.boolean().optional() }),
      ),
    })
    .parse(await request(admin, "/api/requests"));
  return result.courses.find((item) => item.id === adapter);
}
it("출처, 콘텐츠 형식, 인증, 과정과 회차 입력을 관리 권한보다 먼저 확인한다", async () => {
  const anon = api.anonymous();
  await expect(request(anon, training)).rejects.toMatchObject({ status: 401 });
  for (const path of [training + "/courses", training + "/offerings"]) {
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
  await expect(
    saveTrainingCourse(manager, new RawBody("{")),
  ).rejects.toMatchObject({
    ...invalid,
    message: "교육 과정 코드와 이름을 확인하세요.",
  });
  await expect(saveTrainingOffering(manager, {})).rejects.toMatchObject({
    ...invalid,
    message: "모집 기간, 교육 일정, 정원을 확인하세요.",
  });
});

// 과정과 회차에는 optional, default, 배열이 없다. 생성 시 id와 rowVersion은 명시한 null만 허용한다.
it("과정과 회차의 버전, 모집 정원 경합, 결재 단계와 신청자 본인의 수강 승인을 검증한다", async () => {
  const create = {
    requestId: requestId(),
    id: null,
    rowVersion: null,
    code,
    name: "합성 교육 과정",
    active: true,
  };
  await expect(saveTrainingCourse(manager, create)).rejects.toMatchObject(
    denied,
  );
  await expect(
    saveTrainingCourse(admin, { ...create, id: undefined }),
  ).rejects.toMatchObject(invalid);
  await expect(
    saveTrainingCourse(admin, { ...create, id: randomUUID(), rowVersion: 1 }),
  ).rejects.toMatchObject(missing);
  const course = await saveTrainingCourse(admin, create);
  courses.push(course.id);
  await expect(
    saveTrainingCourse(admin, {
      ...create,
      code: " " + code + " ",
      name: " " + create.name + " ",
    }),
  ).resolves.toEqual(course);
  await expect(
    saveTrainingCourse(admin, { ...create, active: false }),
  ).rejects.toMatchObject(reused);
  await expect(
    saveTrainingCourse(admin, { ...create, requestId: requestId() }),
  ).rejects.toMatchObject(conflict);
  await expectTrainingCommand(
    "training.course.save",
    trainingCourseCommand.parse(create),
    course,
    ["code", "name", "active"],
  );
  const edit = {
    ...create,
    requestId: requestId(),
    id: course.id,
    rowVersion: 1,
  };
  await expect(
    saveTrainingCourse(admin, { ...edit, code: "CHANGED" }),
  ).rejects.toMatchObject(invalid);
  await expect(saveTrainingCourse(admin, edit)).resolves.toEqual(course);
  await expect(
    saveTrainingCourse(admin, { ...edit, requestId: requestId() }),
  ).rejects.toMatchObject({
    ...conflict,
    message: "과정이 변경되었습니다. 목록을 다시 조회하세요.",
  });
  const offer = {
    requestId: requestId(),
    id: null,
    rowVersion: null,
    courseId: course.id,
    code,
    enrollFrom: "2020-01-01",
    enrollThrough: "2099-12-30",
    startsOn: "2099-12-30",
    endsOn: "2099-12-31",
    capacity: 1,
    open: true,
  };
  await expect(saveTrainingOffering(manager, offer)).rejects.toMatchObject(
    denied,
  );
  await expect(
    saveTrainingOffering(admin, { ...offer, rowVersion: undefined }),
  ).rejects.toMatchObject(invalid);
  await expect(
    saveTrainingOffering(admin, { ...offer, endsOn: offer.enrollFrom }),
  ).rejects.toMatchObject(invalid);
  await expect(
    saveTrainingOffering(admin, { ...offer, id: randomUUID(), rowVersion: 1 }),
  ).rejects.toMatchObject(missing);
  const offering = await saveTrainingOffering(admin, offer);
  await pinEducationCourse(offering.id, course.id, code, create.name, adapter);
  await expect(
    saveTrainingOffering(admin, { ...offer, code: " " + code + " " }),
  ).resolves.toEqual(offering);
  await expect(
    saveTrainingOffering(admin, { ...offer, capacity: 2 }),
  ).rejects.toMatchObject(reused);
  await expect(
    saveTrainingOffering(admin, { ...offer, requestId: requestId() }),
  ).rejects.toMatchObject(conflict);
  await expectTrainingCommand(
    "training.offering.save",
    trainingOfferingCommand.parse(offer),
    offering,
    [
      "courseId",
      "code",
      "enrollFrom",
      "enrollThrough",
      "startsOn",
      "endsOn",
      "capacity",
      "open",
    ],
  );
  const close = {
    ...offer,
    requestId: requestId(),
    id: offering.id,
    rowVersion: 1,
    open: false,
  };
  await expect(
    saveTrainingOffering(admin, { ...close, code: "CHANGE" }),
  ).rejects.toMatchObject(invalid);
  await expect(saveTrainingOffering(admin, close)).resolves.toEqual(offering);
  expect(
    (await readTraining(manager)).offerings.some(
      (row) => row.id === offering.id,
    ),
  ).toBe(false);
  await expect(
    saveTrainingOffering(admin, { ...close, requestId: requestId() }),
  ).rejects.toMatchObject({
    ...conflict,
    message: "회차가 변경되었습니다. 목록을 다시 조회하세요.",
  });
  await expect(
    saveTrainingOffering(admin, {
      ...close,
      requestId: requestId(),
      rowVersion: 2,
      open: true,
    }),
  ).resolves.toEqual(offering);
  const open = await readTraining(admin);
  expect(open).toMatchObject({ canApply: true, canManage: true });
  expect(open.courses.find((row) => row.id === course.id)).toMatchObject({
    rowVersion: 2,
    code,
  });
  expect(open.offerings.find((row) => row.id === offering.id)).toMatchObject({
    educationCourseId: adapter,
    code,
    available: true,
    reserved: 0,
    rowVersion: 3,
  });
  await expect(catalog()).resolves.toMatchObject({ available: true });
  const a = await prepare(),
    b = await prepare();
  const writes = await Promise.allSettled(
    [a, b].map(async ({ path, input }) =>
      decisionResult.parse(await approval(admin, path, input)),
    ),
  );
  const successes = writes.filter((row) => row.status === "fulfilled");
  expect(successes).toHaveLength(1);
  expect(writes.find((row) => row.status === "rejected")).toMatchObject({
    reason: {
      status: 409,
      code: "CONFLICT",
      message: "이 회차에 접수 또는 승인된 신청이 있습니다.",
    },
  });
  const approved = successes[0].value;
  const { rows } = await db.query(
    `select a.id,a.receipt from approval_requests a join education_submissions s on s.approval_id=a.id where s.course_id=$1 and a.owner_id=$2 and a.status='PENDING'`,
    [adapter, hrId],
  );
  expect(rows).toEqual([{ id: approved.id, receipt: expect.any(String) }]);
  expect(approved).toMatchObject({
    receipt: documentNumber("approvalReceipt", rows[0].receipt),
    status: "PENDING",
  });
  expect(
    (await readTraining(admin)).offerings.find((row) => row.id === offering.id),
  ).toMatchObject({
    available: false,
    reserved: 1,
    educationCourseId: adapter,
  });
  await expect(catalog()).resolves.toMatchObject({ available: false });
  const decide = async (client: Client, rowVersion: number) =>
    decisionResult.parse(
      await approval(
        client,
        "/api/approvals/" + approved.id + "/decision",
        decisionCommand.parse({
          requestId: requestId(),
          rowVersion,
          decision: "APPROVED",
        }),
      ),
    );
  const step = await decide(manager, approved.rowVersion);
  expect(step).toMatchObject({
    id: approved.id,
    status: "PENDING",
    receipt: approved.receipt,
  });
  expect(
    (await readTraining(admin)).history.some((row) => row.id === approved.id),
  ).toBe(false);
  const decision = await decide(reviewer, step.rowVersion);
  expect(decision).toMatchObject({
    id: approved.id,
    status: "APPROVED",
    receipt: approved.receipt,
  });
  expect((await readTraining(admin)).history).toContainEqual(
    expect.objectContaining({ id: approved.id, courseCode: code }),
  );
  expect(
    (await readTraining(reviewer)).history.some(
      (row) => row.id === approved.id,
    ),
  ).toBe(false);
});
