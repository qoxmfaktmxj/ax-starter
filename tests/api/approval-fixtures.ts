import { createHash } from "node:crypto";
import { z } from "zod";
import { expect } from "vitest";
import { submitCommand } from "../../packages/contracts/approvals";
import { documentNumber } from "../../packages/core/document-number";
import { api, type Client, db, expectUpstream } from "./harness";

export const applicantId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
export const managerId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
export const reviewerId = "33333333-3333-4333-8333-333333333333";
export const org = "11111111-1111-4111-8111-111111111111";
export const managerEmployee = "00000000-0000-4000-8000-000000000002";
export const reviewerEmployee = "00000000-0000-4000-8000-000000000005";
export const denied = { status: 403, code: "FORBIDDEN" };
export const missing = { status: 404, code: "NOT_FOUND" };
export const stale = { status: 409, code: "VERSION_CONFLICT" };
export const reused = { status: 409, code: "IDEMPOTENCY_KEY_REUSED" };
export const invalid = { status: 422, code: "VALIDATION" };

export async function request(
  client: Client,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
) {
  const direct =
    !client.direct &&
    process.env.AX_RECORD_SIDE === "rust" &&
    /^\/api\/(approval-policies|requests|approvals)(?:[/?]|$)/.test(path);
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
        approvalId: z.uuid().optional(),
        details: z
          .object({
            formErrors: z.array(z.string()),
            fieldErrors: z.record(z.string(), z.array(z.string())),
          })
          .optional(),
        issues: z
          .array(
            z.strictObject({
              path: z.array(z.union([z.number(), z.string()])),
              message: z.string(),
            }),
          )
          .optional(),
      })
      .parse(res.body);
    throw Object.assign(new Error(problem.message), problem, {
      status: res.status,
      body: res.body,
    });
  }
  return res.body;
}

export const savedDraft = z.strictObject({
  id: z.uuid(),
  rowVersion: z.number().int().positive(),
});
export const approvalResult = savedDraft.extend({
  status: z.enum(["PENDING", "APPROVED", "REJECTED", "WITHDRAWN"]),
  receipt: z.string().regex(/^AX-[0-9]{8,}$/),
});
export async function saveDraft(
  client: Client,
  input: unknown,
  headers?: Record<string, string>,
) {
  return savedDraft.parse(
    await request(client, "/api/requests", input, headers),
  );
}
export async function review(client: Client, id: string) {
  return z
    .strictObject({
      courseId: z.string(),
      courseCode: z.string(),
      courseName: z.string(),
      reason: z.string(),
      steps: z.array(z.strictObject({ label: z.string(), name: z.string() })),
      rowVersion: z.number().int().positive(),
      reviewToken: submitCommand.shape.reviewToken,
    })
    .parse(await request(client, "/api/requests/" + id + "/review"));
}
export async function checkedApproval(raw: unknown) {
  const result = approvalResult.parse(raw);
  const { rows } = await db.query(
    "select receipt from approval_requests where id=$1",
    [result.id],
  );
  expect(rows).toHaveLength(1);
  expect(result.receipt).toBe(
    documentNumber("approvalReceipt", rows[0].receipt),
  );
  return result;
}
export async function submit(
  client: Client,
  id: string,
  input: unknown,
  headers?: Record<string, string>,
) {
  return checkedApproval(
    await request(client, "/api/requests/" + id + "/submit", input, headers),
  );
}

export async function expectCommand(
  actorId: string,
  operation: string,
  requestId: string,
  payload: unknown,
  result: { id: string },
) {
  const { rows } = await db.query(
    `select payload_hash,result,http_status from command_results where actor_id=$1 and operation=$2 and idempotency_key=$3`,
    [actorId, operation, requestId],
  );
  expect(rows).toEqual([
    {
      http_status: 200,
      result,
      payload_hash: createHash("sha256")
        .update(JSON.stringify(payload))
        .digest("hex"),
    },
  ]);
  const audits = await db.query(
    `select * from audit_events where actor_id=$1 and action=$2 and outcome='SUCCESS' and subject_ids=jsonb_build_array($3::text)`,
    [actorId, operation, result.id],
  );
  expect(audits.rows).toHaveLength(1);
  return audits.rows[0];
}
