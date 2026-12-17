import { createHash } from "node:crypto";
import { z } from "zod";
import { expect } from "vitest";
import { type TrainingWorkspace } from "../../packages/contracts/training";
import { api, type Client, db, expectUpstream } from "./harness";

export const hrId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
export const training = "/api/training";
export const invalid = { status: 422, code: "VALIDATION" };
export const denied = { status: 403, code: "FORBIDDEN" };
export const missing = { status: 404, code: "NOT_FOUND" };
export const conflict = { status: 409, code: "CONFLICT" };
export const reused = { status: 409, code: "IDEMPOTENCY_KEY_REUSED" };
export const saved = z.strictObject({ id: z.uuid() });

export async function request(
  client: Client,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  const direct =
    process.env.AX_RECORD_SIDE === "rust" && path.startsWith(training);
  const res = await (direct ? api.via("rust", client) : client).request(
    body === undefined ? "GET" : "POST",
    path,
    body,
    headers,
  );
  expectUpstream(res, path);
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

export async function readTraining(client: Client) {
  const raw = await request(client, training);
  z.strictObject({
    today: z.iso.date(),
    canManage: z.boolean(),
    canApply: z.boolean(),
    courses: z.array(
      z.strictObject({
        id: z.uuid(),
        code: z.string(),
        active: z.boolean(),
        name: z.string(),
        rowVersion: z.number().int(),
      }),
    ),
    offerings: z.array(
      z.strictObject({
        id: z.uuid(),
        courseId: z.uuid(),
        code: z.string(),
        courseName: z.string(),
        educationCourseId: z.string(),
        enrollFrom: z.iso.date(),
        enrollThrough: z.iso.date(),
        startsOn: z.iso.date(),
        endsOn: z.iso.date(),
        capacity: z.number().int(),
        open: z.boolean(),
        rowVersion: z.number().int(),
        reserved: z.number().int(),
        available: z.boolean(),
      }),
    ),
    history: z.array(
      z.strictObject({
        id: z.uuid(),
        courseCode: z.string(),
        courseName: z.string(),
        approvedAt: z.iso.datetime(),
      }),
    ),
  }).parse(raw);
  return raw as TrainingWorkspace;
}
export const saveTrainingCourse = async (client: Client, body: unknown) =>
  saved.parse(await request(client, training + "/courses", body));
export const saveTrainingOffering = async (client: Client, body: unknown) =>
  saved.parse(await request(client, training + "/offerings", body));

export async function expectTrainingCommand(
  operation: string,
  parsed: { requestId: string },
  result: { id: string },
  fields: string[],
) {
  const { rows } = await db.query(
    `select c.payload_hash, c.result, a.changed_fields
     from command_results c join audit_events a on a.actor_id=c.actor_id and a.action=c.operation
     where c.actor_id=$1 and c.operation=$2 and c.idempotency_key=$3 and a.outcome='SUCCESS'
       and a.subject_ids=jsonb_build_array($4::text)`,
    [hrId, operation, parsed.requestId, result.id],
  );
  expect(rows).toEqual([
    {
      payload_hash: createHash("sha256")
        .update(JSON.stringify(parsed))
        .digest("hex"),
      result,
      changed_fields: fields,
    },
  ]);
}

// 교육 신청용 ID는 TR과 임의의 18자리 16진수다. 생성 결과를 확인하고 두 서버의
// 조회와 신청에 같은 키를 쓰도록 이 시험에서 생성한 회차의 연결만 바꾼다.
export async function pinEducationCourse(
  offeringId: string,
  courseId: string,
  code: string,
  name: string,
  fixedId: string,
) {
  const tx = await db.connect();
  try {
    await tx.query("begin");
    const { rows } = await tx.query(
      `select e.id,e.code,e.name,e.accepting_requests from training_offerings o
       join education_courses e on e.id=o.education_course_id
       where o.id=$1 and o.course_id=$2 for update`,
      [offeringId, courseId],
    );
    expect(rows).toEqual([
      {
        id: expect.stringMatching(/^TR[0-9a-f]{18}$/),
        code,
        name,
        accepting_requests: true,
      },
    ]);
    const original = rows[0].id;
    await tx.query(
      "insert into education_courses(id,code,name,accepting_requests) select $1,$1,name,accepting_requests from education_courses where id=$2",
      [fixedId, original],
    );
    await tx.query(
      "update training_offerings set education_course_id=$1 where id=$2",
      [fixedId, offeringId],
    );
    await tx.query("delete from education_courses where id=$1", [original]);
    await tx.query("update education_courses set code=$1 where id=$2", [
      code,
      fixedId,
    ]);
    await tx.query("commit");
  } catch (error) {
    await tx.query("rollback");
    throw error;
  } finally {
    tx.release();
  }
}

// 새로 만든 과정에 연결된 회차와 교육 신청용 과정만 지운다.
export async function cleanupCourses(courseIds: string[]) {
  await db.query(
    `with removed as (delete from training_offerings where course_id=any($1) returning education_course_id)
    delete from education_courses where id in (select education_course_id from removed)`,
    [courseIds],
  );
  await db.query("delete from training_courses where id=any($1)", [courseIds]);
}
