"use client";

import { useRef, useState } from "react";
import type { MesEvent, MesOrder, MesOrders } from "@/packages/contracts/mes";
import { ConfirmDialog } from "@/packages/ui/ConfirmDialog";
import { formatDecimal } from "@/packages/ui/formatDecimal";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import { Notice } from "@/packages/ui/workspace/Notice";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { orderStates } from "../MesStatus";
import { useDraftGuard } from "../NavigationGuard";
import { useMutation } from "../PageShell";
import { useLive } from "../useLive";
import { Events } from "./Events";
import { Operations } from "./Operations";

type Ask = { kind: "withdraw" | "receive" } | { kind: "void"; event: MesEvent };

/** 작업지시 하나의 공정, 현장 기록과 생산 담당의 처리. */
export function OrderDetail({
  order,
  data,
  at,
  saved,
}: {
  order: MesOrder;
  data: MesOrders;
  at: number;
  saved: (message: string) => void;
}) {
  const { t, dateFormat } = useLanguage();
  const mutation = useMutation();
  const heading = useRef<HTMLHeadingElement>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [note, setNote] = useState("");
  const draft = ask?.kind === "void" ? note : "";
  useDraftGuard({
    dirty: Boolean(draft),
    busy: mutation.busy,
    recovery: draft,
  });
  // 주소의 # 뒤는 서버로 가지 않는다. 작업지시를 다시 읽을 때마다 기록도 다시 읽는다.
  const history = useLive<MesEvent[]>("/api/mes/orders/" + order.id + "#" + at);
  const last = order.operations.at(-1);
  const good = last?.state === "DONE" ? last.good : "0";
  const unit = order.item.unit;
  const open = (next: Ask) => {
    mutation.setError("");
    setNote("");
    setAsk(next);
  };
  const send = (command: object, message: string) =>
    void mutation.run(async () => {
      try {
        await mutation.send("/api/mes/orders", {
          orgId: data.orgId,
          rowVersion: order.rowVersion,
          ...command,
        });
      } catch (error) {
        // 현장이 먼저 바꿨을 수 있다. 최신 상태를 다시 읽고 오류는 창에 남긴다.
        saved("");
        throw error;
      }
      setAsk(null);
      saved(message);
    });
  const facts: [string, string][] = [
    ["품목", order.item.code + " / " + order.item.name],
    ["지시 수량", formatDecimal(order.quantity) + " " + unit],
    ["로트 번호", order.lotCode],
    ["납기", order.dueOn ?? "-"],
    ["상태", t(orderStates[order.state])],
    ["배포 시각", dateFormat.format(new Date(order.releasedAt))],
  ];
  if (order.closedAt)
    facts.push(["마감 시각", dateFormat.format(new Date(order.closedAt))]);
  const dialogs = {
    withdraw: {
      title: "배포 취소",
      description: formatMessage(
        t(
          "로트 번호({0})를 지우고 재고/생산의 일반 작업지시로 되돌립니다. 현장 목록에서도 사라집니다.",
        ),
        [order.lotCode],
      ),
      confirmLabel: "배포 취소",
      cancelLabel: "닫기",
      onConfirm: () =>
        send(
          { action: "withdraw", orderId: order.id },
          t("배포를 취소했습니다."),
        ),
    },
    receive: {
      title: good === "0" ? "양품 없이 마감" : "완제품 입고",
      description:
        good === "0"
          ? t(
              "양품이 없습니다. 쓴 자재만 출고하고 작업지시를 마감합니다. 마감한 뒤에는 기록을 고칠 수 없습니다.",
            )
          : formatMessage(
              t(
                "양품 {0} {1} 전부를 로트 번호 {2}에 입고하고 쓴 자재를 출고합니다. 마감한 뒤에는 기록을 고칠 수 없습니다.",
              ),
              [formatDecimal(good), unit, order.lotCode],
            ),
      confirmLabel: good === "0" ? "양품 없이 마감" : "완제품 입고",
      cancelLabel: "취소",
      onConfirm: () =>
        send(
          { action: "receive", orderId: order.id },
          good === "0"
            ? t("작업지시를 마감했습니다.")
            : formatMessage(t("완제품 {0} {1} 입고를 마쳤습니다."), [
                formatDecimal(good),
                unit,
              ]),
        ),
    },
    void: {
      title: "기록 취소",
      description:
        "원래 기록은 취소 표시와 함께 남고 수량에서 빠집니다. 완료한 공정의 보고를 취소하면 그 공정은 정지 상태로 돌아갑니다.",
      confirmLabel: "기록 취소",
      cancelLabel: "닫기",
      onConfirm: () =>
        ask?.kind === "void" &&
        send(
          { action: "void", eventId: ask.event.id, note },
          t("기록을 취소했습니다."),
        ),
    },
  };
  return (
    <GridPanel>
      <div className="mesDetailHead">
        <h2 ref={heading} tabIndex={-1}>
          {t("작업지시") + " " + order.code}
        </h2>
        {order.state === "WAITING" && (
          <ActionButton onClick={() => open({ kind: "withdraw" })}>
            {t("배포 취소")}
          </ActionButton>
        )}
        {order.state === "READY" && (
          <ActionButton primary onClick={() => open({ kind: "receive" })}>
            {t(good === "0" ? "양품 없이 마감" : "완제품 입고")}
          </ActionButton>
        )}
      </div>
      <dl className="manufacturingFields rfqFacts">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{t(label)}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <Operations order={order} data={data} at={at} />
      <Events
        order={order}
        history={history}
        cancel={(event) => open({ kind: "void", event })}
      />
      {ask && (
        <ConfirmDialog
          open
          pending={mutation.busy}
          returnFocusRef={heading}
          onCancel={() => setAsk(null)}
          {...dialogs[ask.kind]}
        >
          {(ask.kind === "void" || mutation.error) && (
            <>
              {ask.kind === "void" && (
                <TextField
                  label="취소 사유"
                  required
                  maxLength={500}
                  autoComplete="off"
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                />
              )}
              <Notice tone="error">{t(mutation.error)}</Notice>
            </>
          )}
        </ConfirmDialog>
      )}
    </GridPanel>
  );
}
