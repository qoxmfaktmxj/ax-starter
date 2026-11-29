"use client";

import { useRef, useState, type FormEvent } from "react";
import type { OrderSource, OrderView } from "@/packages/contracts/purchasing";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { postJson, RequestFailure } from "../approvals/client";
import { clientUuid } from "../clientUuid";
import {
  usePurchaseNavigation,
  usePurchaseExpiry,
} from "../purchasing/PurchaseNavigation";

type ReceiptInput = { itemId: string; quantity: string; location: string };
type ReceiptAction =
  | { action: "confirm" }
  | {
      action: "receive";
      sourceLineId: string;
      quantity: number;
      location: string;
    };
type Submission = {
  url: string;
  body: ReceiptAction & { orderId: string; requestId: string };
};
type Entry = ReceiptInput & {
  approvalId: string;
  command?: Submission;
  busy?: boolean;
  error?: string;
};
const blank: ReceiptInput = { itemId: "", location: "", quantity: "" };

// 발주 상세가 재조회되는 동안에도 요청 본문과 멱등 키는 승인 요청 목록이 소유한다.
export function useReceiptDrafts() {
  const unauthorized = usePurchaseExpiry();
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  const current = useRef(entries);
  function put(orderId: string, entry: Entry | null) {
    const next = { ...current.current };
    if (entry) next[orderId] = entry;
    else delete next[orderId];
    current.current = next;
    setEntries(next);
  }
  function change(approvalId: string, orderId: string, value: ReceiptInput) {
    if (!current.current[orderId]?.command)
      put(orderId, { approvalId, ...value });
  }
  function discardInputs(approvalId: string) {
    for (const [id, entry] of Object.entries(current.current)) {
      if (entry.approvalId === approvalId && !entry.command) put(id, null);
    }
  }
  async function submit(
    approvalId: string,
    orderId: string,
    data: ReceiptAction,
    reload: () => void,
  ) {
    const previous = current.current[orderId] ?? { approvalId, ...blank };
    if (previous.busy) return;
    const command = previous.command ?? {
      url: "/api/purchase-requests/" + approvalId + "/fulfillment",
      body: { ...data, requestId: clientUuid(), orderId },
    };
    put(orderId, { ...previous, command, busy: true, error: undefined });
    try {
      await postJson(command.url, command.body, unauthorized);
    } catch (e) {
      const unknown =
        !(e instanceof RequestFailure) || e.status >= 500 || e.status === 408;
      put(orderId, {
        ...previous,
        command: unknown ? command : undefined,
        busy: false,
        error: e instanceof Error ? e.message : "요청을 처리하지 못했습니다.",
      });
      return;
    }
    put(orderId, null);
    reload();
  }
  return { entries, change, discardInputs, submit };
}

export function OrderReceiving({
  source,
  order,
  reload,
  receiving,
}: {
  source: OrderSource;
  order: OrderView;
  reload: () => void;
  receiving: ReturnType<typeof useReceiptDrafts>;
}) {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const entry = receiving.entries[order.id],
    input = entry ?? blank;
  const open = order.lines.filter((line) => line.quantity > line.received);
  const itemId = input.itemId || open[0]?.sourceLineId || "";
  const line = order.lines.find((l) => l.sourceLineId === itemId);
  const remaining = line ? line.quantity - line.received : 0;
  function change(patch: Partial<ReceiptInput>) {
    receiving.change(source.id, order.id, {
      itemId,
      location: input.location,
      quantity: input.quantity,
      ...patch,
    });
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    const action: ReceiptAction = order.confirmedAt
      ? {
          action: "receive",
          sourceLineId: itemId,
          quantity: Number(input.quantity),
          location: input.location.trim(),
        }
      : { action: "confirm" };
    void receiving.submit(source.id, order.id, action, reload);
  }
  if (entry?.command) {
    const command = entry.command.body;
    return (
      <form
        onSubmit={(e) => e.preventDefault()}
        className="inboxActions"
        aria-label={t("발주 및 입고") + " " + order.number}
      >
        {command.action === "receive" && (
          <span>
            {
              source.lines.find((l) => l.sourceLineId === command.sourceLineId)
                ?.name
            }{" "}
            / {command.quantity} / {command.location}
          </span>
        )}
        <p role="status">
          {t(
            entry.busy ? "처리 중입니다." : "등록 결과를 확인하지 못했습니다.",
          )}
        </p>
        {!entry.busy && (
          <ActionButton
            onClick={() =>
              void receiving.submit(source.id, order.id, command, reload)
            }
          >
            {t("등록 결과 확인")}
          </ActionButton>
        )}
      </form>
    );
  }
  const showInput = Boolean(order.confirmedAt && (open.length || input.itemId));
  const options = line && !remaining ? [...open, line] : open;
  return (
    <form
      onSubmit={submit}
      aria-label={t("발주 및 입고") + " " + order.number}
      className="inboxActions"
    >
      {showInput && (
        <>
          <label>
            {t("입고 품목")}
            <select
              value={itemId}
              onChange={(e) => {
                const next = e.target.value;
                if (input.quantity)
                  navigate(() => change({ itemId: next, quantity: "" }));
                else change({ itemId: next });
              }}
            >
              {options.map((l) => (
                <option key={l.sourceLineId} value={l.sourceLineId}>
                  {
                    source.lines.find((i) => i.sourceLineId === l.sourceLineId)
                      ?.name
                  }{" "}
                  ({t("미입고")} {l.quantity - l.received})
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("입고 위치")}
            <input
              required
              maxLength={80}
              value={input.location}
              onChange={(e) => change({ location: e.target.value })}
            />
          </label>
          <label>
            {t("입고 수량")}
            <input
              required
              type="number"
              min={1}
              max={remaining}
              step={1}
              value={input.quantity}
              onChange={(e) => change({ quantity: e.target.value })}
            />
          </label>
          {(remaining === 0 || Number(input.quantity) > remaining) && (
            <p role="alert">
              {t("미입고 수량이 변경되었습니다. 잔량을 확인하세요.")}
            </p>
          )}
        </>
      )}
      {!order.confirmedAt || showInput ? (
        <ActionButton type="submit" disabled={showInput && !remaining}>
          {t(order.confirmedAt ? "입고 등록" : "발주 확정")}
        </ActionButton>
      ) : (
        <span role="status">{t("입고 완료")}</span>
      )}
      {entry?.error && (
        <>
          <p role="alert">{t(entry.error)}</p>
          <ActionButton onClick={reload}>{t("다시 조회")}</ActionButton>
        </>
      )}
    </form>
  );
}
