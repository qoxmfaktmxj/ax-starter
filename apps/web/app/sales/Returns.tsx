"use client";

import { useState, type FormEvent } from "react";
import type { SalesDocument, SalesWorkspace } from "@/packages/contracts/sales";
import type { SalesReturnWorkspace } from "@/packages/contracts/sales-return";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import { FetchState, useMutation } from "../purchasing/Workspace";

export function SalesReturns({
  document,
  data,
  back,
}: {
  document: SalesDocument;
  data: SalesWorkspace;
  back: () => void;
}) {
  const { t, dateFormat } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const navigate = usePurchaseNavigation();
  const remote = useRemote<SalesReturnWorkspace>(
    "/api/sales/returns?orgId=" + data.orgId + "&deliveryId=" + document.id,
    unauthorized,
  );
  const mutation = useMutation();
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [lots, setLots] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [dirty, setDirty] = useState(false);
  usePurchaseDraft({ dirty, busy: mutation.busy });
  if (!remote.data) return <FetchState {...remote} />;
  const { lines, returns } = remote.data;
  const uses = (item: (typeof lines)[number]) => [
    { id: null, label: t("미청구"), returnable: item.unbilled },
    ...item.invoices.map((invoice) => ({ ...invoice, label: invoice.number })),
  ];
  const key = (itemId: string, ref: string | null) =>
    itemId + "/" + (ref ?? "");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const warehouseId = String(fields.get("warehouseId"));
    const selected = lines.flatMap((item) =>
      uses(item).flatMap((use) => {
        const quantity = amounts[key(item.itemId, use.id)];
        return quantity && Number(quantity) > 0
          ? [{ itemId: item.itemId, invoiceId: use.id, quantity }]
          : [];
      }),
    );
    if (!selected.length) return;
    const lotAllocations = lines.flatMap((item) =>
      item.lots.flatMap((lot) => {
        const quantity = lots[key(item.itemId, lot.lotId)];
        return quantity && Number(quantity) > 0
          ? [
              {
                itemId: item.itemId,
                lotId: lot.lotId,
                warehouseId,
                direction: "IN",
                quantity,
              },
            ]
          : [];
      }),
    );
    void mutation.run(async () => {
      const result = await mutation.send<{ number: string }>("/api/sales", {
        action: "return",
        orgId: data.orgId,
        sourceId: document.id,
        warehouseId,
        reason: fields.get("reason"),
        lines: selected,
        lotAllocations,
      });
      setNotice(result.number);
      setAmounts({});
      setLots({});
      setDirty(false);
      remote.reload();
    });
  }
  const canReturn = lines.some((row) => Number(row.returnable) > 0);
  return (
    <>
      <div className="inboxActions">
        <ActionButton onClick={() => navigate(back)}>
          {t("납품 목록으로")}
        </ActionButton>
      </div>
      {notice && (
        <p role="status">
          {notice} / {t("실물 반품을 확정했습니다.")}
        </p>
      )}
      <GridPanel title="실물 반품">
        <form
          className="salesDetail"
          onSubmit={submit}
          onChange={() => {
            setDirty(true);
            setNotice("");
          }}
        >
          <p>
            <strong>{t("원납품")}</strong> / {document.number} /{" "}
            {document.customerName}
          </p>
          <p>
            {t(
              "반품은 재고에 입고됩니다. 재납품은 수주 잔량에서 별도로 처리하세요.",
            )}
          </p>
          {canReturn ? (
            <>
              {lines.map((item) => (
                <section
                  className="salesReturnLine"
                  key={item.itemId}
                  aria-label={item.code + " / " + item.name}
                >
                  <h3>
                    {item.code} / {item.name}
                  </h3>
                  <p>
                    {formatMessage(
                      t("납품 {0} / 반품 {1} / 반품 가능 {2} {3}"),
                      [
                        item.delivered,
                        item.returned,
                        item.returnable,
                        item.unit,
                      ],
                    )}
                  </p>
                  <div className="salesReturnFields">
                    {uses(item).map((use) => (
                      <TextField
                        key={key(item.itemId, use.id)}
                        label={formatMessage(t("{0} 반품 수량"), [use.label])}
                        hint={formatMessage(t("반품 가능 {0} {1}"), [
                          use.returnable,
                          item.unit,
                        ])}
                        type="number"
                        min="0"
                        max={use.returnable}
                        step="1"
                        disabled={Number(use.returnable) === 0}
                        value={amounts[key(item.itemId, use.id)] ?? ""}
                        onChange={(event) =>
                          setAmounts({
                            ...amounts,
                            [key(item.itemId, use.id)]: event.target.value,
                          })
                        }
                      />
                    ))}
                  </div>
                  {item.lots.length > 0 && (
                    <div className="salesReturnFields">
                      {item.lots.map((lot) => (
                        <TextField
                          key={lot.lotId}
                          label={formatMessage(t("LOT {0} 수량"), [lot.code])}
                          hint={formatMessage(t("반품 가능 {0} {1}"), [
                            lot.quantity,
                            item.unit,
                          ])}
                          type="number"
                          min="0"
                          max={lot.quantity}
                          step="0.000001"
                          value={lots[key(item.itemId, lot.lotId)] ?? ""}
                          onChange={(event) =>
                            setLots({
                              ...lots,
                              [key(item.itemId, lot.lotId)]: event.target.value,
                            })
                          }
                        />
                      ))}
                    </div>
                  )}
                </section>
              ))}
              <div className="salesReturnFields">
                <label className="workField">
                  {t("반품 창고")}
                  <select
                    name="warehouseId"
                    required
                    defaultValue={document.warehouseId ?? ""}
                  >
                    <option value="">{t("창고 선택")}</option>
                    {data.warehouses.map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.code} / {row.name}
                      </option>
                    ))}
                  </select>
                </label>
                <TextField
                  name="reason"
                  label="반품 사유"
                  maxLength={200}
                  required
                />
              </div>
              {mutation.error && (
                <p className="inboxError" role="alert">
                  {t(mutation.error)}
                </p>
              )}
              <div className="inboxActions">
                <ActionButton
                  primary
                  type="submit"
                  pending={mutation.busy}
                  disabled={!Object.values(amounts).some((v) => Number(v) > 0)}
                >
                  {t("실물 반품 확정")}
                </ActionButton>
              </div>
            </>
          ) : (
            <p role="status">
              {t("이 납품에서 반품할 수 있는 잔량이 없습니다.")}
            </p>
          )}
        </form>
      </GridPanel>
      <GridPanel title="실물 반품 이력">
        {returns.length > 0 ? (
          <ul className="inboxRows">
            {returns.map((row) => (
              <li key={row.id} className="salesDetail">
                <strong>{row.number}</strong>
                <p>
                  {
                    data.warehouses.find(
                      (warehouse) => warehouse.id === row.warehouseId,
                    )?.name
                  }{" "}
                  / {dateFormat.format(new Date(row.createdAt))} / {row.reason}
                </p>
                <ul>
                  {row.lines.map((line) => {
                    const source = lines.find(
                      (item) => item.itemId === line.itemId,
                    );
                    const invoice = source?.invoices.find(
                      (item) => item.id === line.invoiceId,
                    );
                    return (
                      <li key={line.id}>
                        {source?.code} / {source?.name} / {line.quantity}{" "}
                        {source?.unit} /{" "}
                        {line.invoiceId
                          ? (invoice?.number ?? line.invoiceId)
                          : t("미청구")}
                      </li>
                    );
                  })}
                </ul>
              </li>
            ))}
          </ul>
        ) : (
          <p className="salesDetail">{t("등록된 반품 이력이 없습니다.")}</p>
        )}
      </GridPanel>
    </>
  );
}
