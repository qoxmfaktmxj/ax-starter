import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import type { SeveranceSettlement } from "../../contracts/severance-tax";
import type { severanceCommand } from "../../contracts/severance-workspace";
import type { ExecutionContext } from "../../core/authz";
import {
  calculateSeveranceTax,
  severancePayoutPostingAmounts,
} from "../../core/severance-tax";
import type { approvalActor, ApprovalTx } from "../approvals/service";
import { serverTime } from "../attendance/service";
import { ApiError } from "../auth/context";
import { auditEvents } from "../db/schema";
import { createPostedJournal } from "../finance/service";
import { financeAccounts } from "../finance/tables";
import { severanceCases } from "./severance-tables";

type SettleInput = Extract<
  ReturnType<typeof severanceCommand.parse>,
  { action: "settle" }
>;
const invalid = (message: string) => new ApiError(422, "VALIDATION", message);
const conflict = (message: string) =>
  new ApiError(409, "SEVERANCE_CONFLICT", message);

async function postingLines(
  tx: ApprovalTx,
  parts: ReturnType<typeof severancePayoutPostingAmounts>,
) {
  const choices = await tx
    .select()
    .from(financeAccounts)
    .where(
      inArray(
        financeAccounts.code,
        parts.map(({ code }) => code),
      ),
    )
    .orderBy(financeAccounts.id)
    .for("share");
  return parts.map((part) => {
    const account = choices.find(
      ({ code, active, type }) =>
        code === part.code &&
        active &&
        type === (part.code === "5110" ? "EXPENSE" : "LIABILITY"),
    );
    if (!account)
      throw invalid(
        "퇴직급여(5110), 예수금(2300), 미지급퇴직금(2210), 퇴직연금 이전 미지급금(2220) 계정의 사용 상태와 분류를 확인하세요.",
      );
    return { accountId: account.id, debit: part.debit, credit: part.credit };
  });
}

// The caller authorizes the actor and records the idempotent command result.
export async function settleSeverance(
  tx: ApprovalTx,
  ctx: ExecutionContext,
  actor: Awaited<ReturnType<typeof approvalActor>>,
  input: SettleInput,
) {
  const [draft] = await tx
    .select()
    .from(severanceCases)
    .where(eq(severanceCases.caseId, input.caseId))
    .for("update");
  if (!draft?.finalizedAt) throw conflict("퇴직금 산정을 먼저 확정하세요.");
  if (draft.settledAt)
    throw conflict("이미 퇴직소득세와 지급 전표를 확정했습니다.");
  if (draft.rowVersion !== input.rowVersion)
    throw conflict("퇴직금 초안이 변경되었습니다. 다시 조회하세요.");
  const { snapshot } = draft;
  const gross = snapshot.result.grossWon;
  if (snapshot.result.status !== "CALCULATED" || !gross || gross === "0")
    throw invalid("지급할 퇴직금 확정액이 없습니다.");
  const { payoutDate, irpTransfer } = input.payout;
  if (payoutDate < snapshot.retiredOn)
    throw invalid("지급일은 마지막 재직일과 같거나 그 이후여야 합니다.");
  const tax = calculateSeveranceTax({
    retirementIncome: gross,
    hireDate: snapshot.hireDate,
    lastEmploymentDate: snapshot.retiredOn,
    serviceExclusions: (snapshot.evidence.serviceExclusions ?? []).map(
      ({ from, to }) => ({ from, to }),
    ),
    irpTransfer: irpTransfer?.amount ?? "0",
  });
  if (tax.status !== "CALCULATED")
    throw invalid(
      tax.issues[0]?.message ?? "퇴직소득세 산정 조건을 확인하세요.",
    );
  const lines = await postingLines(tx, severancePayoutPostingAmounts(tax));
  const journal = await createPostedJournal(
    tx,
    {
      id: randomUUID(),
      postingDate: payoutDate,
      description: snapshot.retiredOn + " 퇴직 / 퇴직금 지급 확정",
    },
    lines,
  );
  await tx.insert(auditEvents).values({
    actorId: actor.id,
    correlationId: ctx.correlationId,
    action: "finance.source.post",
    outcome: "SUCCESS",
    subjectIds: [journal.id],
    changedFields: ["ledger"],
    source: "web",
  });
  const now = await serverTime(tx);
  const settlement: SeveranceSettlement = {
    payoutDate,
    irpTransfer,
    tax,
    journalId: journal.id,
    journalNo: journal.number,
    settledAt: now.toISOString(),
  };
  const [saved] = await tx
    .update(severanceCases)
    .set({
      settlement,
      journalId: journal.id,
      settledBy: actor.id,
      settledAt: now,
      rowVersion: draft.rowVersion + 1,
    })
    .where(eq(severanceCases.id, draft.id))
    .returning({
      id: severanceCases.id,
      rowVersion: severanceCases.rowVersion,
    });
  return saved;
}
