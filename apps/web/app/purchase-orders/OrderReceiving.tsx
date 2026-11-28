"use client";

import { useState, type FormEvent } from "react";
import type { OrderSource, OrderView } from "@/packages/contracts/purchasing";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { useMutation } from "../purchasing/Workspace";

export function OrderReceiving({
  source,
  order,
  reload,
}: {
  source: OrderSource;
  order: OrderView;
  reload: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [itemId, selectItem] = useState("");
  const [quantity, setQuantity] = useState("");
  const [location, setLocation] = useState("");
  const open = order.lines.filter((line) => line.quantity > line.received);
  const selected = open.find((line) => line.sourceLineId === itemId) ?? open[0];
  const url = "/api/purchase-requests/" + source.id + "/fulfillment";
  function save(event: FormEvent) {
    event.preventDefault();
    const data =
      order.confirmedAt && selected
        ? {
            action: "receive",
            sourceLineId: selected.sourceLineId,
            quantity: Number(quantity),
            location: location.trim(),
          }
        : { action: "confirm" };
    void mutation.run(async () => {
      await mutation.send(url, { ...data, orderId: order.id });
      setQuantity("");
      reload();
    });
  }
  return (
    <form
      onSubmit={save}
      aria-label={t("발주 및 입고") + " " + order.number}
      className="inboxActions"
    >
      {order.confirmedAt && selected && (
        <>
          <label>
            {t("입고 품목")}
            <select
              value={selected.sourceLineId}
              onChange={(e) => {
                selectItem(e.target.value);
                setQuantity("");
              }}
            >
              {open.map((line) => (
                <option key={line.sourceLineId} value={line.sourceLineId}>
                  {
                    source.lines.find(
                      (item) => item.sourceLineId === line.sourceLineId,
                    )?.name
                  }{" "}
                  ({t("미입고")} {line.quantity - line.received})
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("입고 위치")}
            <input
              required
              maxLength={80}
              value={location}
              onChange={(e) => setLocation(e.target.value)}
            />
          </label>
          <label>
            {t("입고 수량")}
            <input
              required
              type="number"
              min={1}
              max={selected.quantity - selected.received}
              step={1}
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
            />
          </label>
        </>
      )}
      {!order.confirmedAt || open.length > 0 ? (
        <ActionButton type="submit" disabled={mutation.busy}>
          {t(order.confirmedAt ? "입고 등록" : "발주 확정")}
        </ActionButton>
      ) : (
        <span role="status">{t("입고 완료")}</span>
      )}
      {mutation.error && (
        <>
          <p role="alert">{t(mutation.error)}</p>
          <ActionButton onClick={reload}>
            {t("입력 초기화 후 다시 조회")}
          </ActionButton>
        </>
      )}
    </form>
  );
}
