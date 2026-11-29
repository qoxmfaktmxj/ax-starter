"use client";
import {
  formatMessage,
  useLanguage,
} from "../../../../packages/ui/i18n/LanguageProvider";

import {
  usePurchaseDraft,
  usePurchaseNavigation,
  usePurchaseExpiry,
} from "../purchasing/PurchaseNavigation";
import { OrderReceiving, useReceiptDrafts } from "./OrderReceiving";
import { useState } from "react";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import type { OrderSource } from "@/packages/contracts/purchasing";
import { useRemote, RequestFailure } from "../approvals/client";
import {
  PurchaseShell,
  FetchState,
  useMutation,
} from "../purchasing/Workspace";
type Catalog = {
  rows: { id: string; receipt: string; title: string; organization: string }[];
  hasNext: boolean;
  suppliers: { id: string; name: string; code: string }[];
};
function focusReview(heading: HTMLHeadingElement | null) {
  heading?.focus();
}

function Allocate({
  id,
  catalog,
  receiving,
}: {
  id: string;
  catalog: Catalog;
  receiving: ReturnType<typeof useReceiptDrafts>;
}) {
  const { t } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const url = "/api/purchase-requests/" + id + "/orders",
    source = useRemote<OrderSource>(url, unauthorized),
    mutation = useMutation();
  const [supplier, setSupplier] = useState(""),
    [quantities, setQuantities] = useState<Record<string, string>>({}),
    [confirming, confirm] = useState(false),
    [created, setCreated] = useState("");
  const [invalid, setInvalid] = useState<{
    field: string;
    message: string;
  } | null>(null);
  usePurchaseDraft({
    dirty: Boolean(supplier || Object.values(quantities).some(Boolean)),
    busy: mutation.busy,
    recovery: [supplier, ...Object.values(quantities)]
      .filter(Boolean)
      .join(" / "),
  });
  function fieldError(field: string, message: string) {
    setInvalid({ field, message });
    requestAnimationFrame(() => document.getElementById(field)?.focus());
  }
  if (!source.data) return <FetchState {...source} />;
  const doc = source.data;
  const lines = doc.lines
    .filter(
      (l) =>
        quantities[l.sourceLineId] !== undefined &&
        quantities[l.sourceLineId] !== "",
    )
    .map((l) => ({
      sourceLineId: l.sourceLineId,
      quantity: Number(quantities[l.sourceLineId]),
    }));
  function verify() {
    mutation.setError("");
    setCreated("");
    if (!supplier) {
      fieldError("order-supplier", "발주 공급사를 선택하세요.");
      return;
    }
    if (!lines.length) {
      const first = doc.lines.find((l) => l.remaining > 0);
      if (first) fieldError(first.sourceLineId, "배정할 수량을 입력하세요.");
      return;
    }
    for (const l of lines) {
      const item = doc.lines.find((i) => i.sourceLineId === l.sourceLineId)!;
      if (
        !Number.isInteger(l.quantity) ||
        l.quantity <= 0 ||
        l.quantity > item.remaining
      ) {
        fieldError(
          l.sourceLineId,
          item.remaining
            ? "1~" + item.remaining + item.unit + "의 정수를 입력하세요."
            : "이미 배정된 품목입니다. 배정 수량을 지우세요.",
        );
        return;
      }
    }
    setInvalid(null);
    confirm(true);
  }
  function create() {
    void mutation.run(async () => {
      try {
        const r = await mutation.send<{ number: string }>(url, {
          supplierId: supplier,
          lines,
        });
        setCreated(r.number);
        setQuantities({});
        setSupplier("");
        confirm(false);
        source.reload();
      } catch (e) {
        if (e instanceof RequestFailure && e.status < 500) {
          confirm(false);
          source.reload();
        }
        throw e;
      }
    });
  }
  const state = doc.lines.every((l) => !l.remaining)
    ? "전환 완료"
    : doc.orders.length
      ? "부분 전환"
      : "미전환";
  return (
    <section className="inboxPanel" aria-label={t("발주 배정")}>
      <h2>
        {doc.receipt} / {doc.title}
      </h2>
      <p>
        {doc.organization} / {t(state)}
      </p>
      {created && (
        <p role="status">
          {created} {t("발주 초안을 생성했습니다.")}
        </p>
      )}
      {mutation.error && (
        <p role="alert" className="inboxError">
          {t(mutation.error)}
        </p>
      )}
      {state === "전환 완료" ? (
        <section aria-label={t("품목별 전환 결과")}>
          <h3>{t("품목별 전환 결과")}</h3>
          <ul>
            {doc.lines.map((l) => (
              <li key={l.sourceLineId}>
                {l.name} {t("/ 승인")} {l.quantity}
                {l.unit}
                {t(", 잔량")} {l.remaining}
                {l.unit}
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <fieldset disabled={mutation.busy}>
          {!confirming ? (
            <>
              <label>
                {t("발주 공급사")}
                <select
                  aria-label={t("발주 공급사")}
                  id="order-supplier"
                  aria-invalid={
                    invalid?.field === "order-supplier" || undefined
                  }
                  aria-describedby={
                    invalid?.field === "order-supplier"
                      ? "supplier-error"
                      : undefined
                  }
                  value={supplier}
                  onChange={(e) => {
                    setInvalid(null);
                    setSupplier(e.target.value);
                  }}
                >
                  <option value="">{t("공급사 선택")}</option>
                  {catalog.suppliers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code} / {s.name}
                    </option>
                  ))}
                </select>
                {invalid?.field === "order-supplier" && (
                  <small
                    id="supplier-error"
                    role="alert"
                    className="inboxError"
                  >
                    {t(invalid.message)}
                  </small>
                )}
              </label>
              {doc.lines.map((l) =>
                !l.remaining && !quantities[l.sourceLineId] ? (
                  <p key={l.sourceLineId}>
                    {l.name} {t("/ 승인")} {l.quantity}
                    {l.unit}
                    {t(", 잔량 0")}
                    {l.unit}
                  </p>
                ) : (
                  <label key={l.sourceLineId}>
                    {l.name} {t("/ 승인")} {l.quantity}
                    {l.unit}
                    {t(", 잔량")} {l.remaining}
                    {l.unit}
                    <input
                      aria-invalid={
                        invalid?.field === l.sourceLineId || undefined
                      }
                      aria-describedby={
                        invalid?.field === l.sourceLineId
                          ? "allocation-error"
                          : undefined
                      }
                      id={l.sourceLineId}
                      aria-label={formatMessage(t("{0} 배정 수량"), [l.name])}
                      type="number"
                      min="1"
                      max={l.remaining}
                      step="1"
                      disabled={!l.remaining && !quantities[l.sourceLineId]}
                      value={quantities[l.sourceLineId] ?? ""}
                      onChange={(e) => {
                        setInvalid(null);
                        setQuantities({
                          ...quantities,
                          [l.sourceLineId]: e.target.value,
                        });
                      }}
                    />
                    {invalid?.field === l.sourceLineId && (
                      <small
                        id="allocation-error"
                        role="alert"
                        className="inboxError"
                      >
                        {t(invalid.message)}
                      </small>
                    )}
                  </label>
                ),
              )}
              <div>
                <ActionButton primary id="order-verify" onClick={verify}>
                  {t("배정 검토")}
                </ActionButton>
              </div>
            </>
          ) : (
            <>
              <h3 ref={focusReview} tabIndex={-1}>
                {t("발주 초안 확인")}
              </h3>
              <p>{catalog.suppliers.find((s) => s.id === supplier)?.name}</p>
              <ul>
                {lines.map((l) => {
                  const item = doc.lines.find(
                    (i) => i.sourceLineId === l.sourceLineId,
                  )!;
                  return (
                    <li key={l.sourceLineId}>
                      {item.name} / {l.quantity}
                      {item.unit}
                    </li>
                  );
                })}
              </ul>
              <div className="inboxActions">
                <ActionButton
                  onClick={() => {
                    confirm(false);
                    requestAnimationFrame(() =>
                      document.getElementById("order-verify")?.focus(),
                    );
                  }}
                >
                  {t("다시 수정")}
                </ActionButton>
                <ActionButton primary onClick={create}>
                  {t("발주 초안 생성")}
                </ActionButton>
              </div>
            </>
          )}
        </fieldset>
      )}
      {doc.orders.length > 0 && (
        <>
          <h3>{t("연결된 발주")}</h3>
          {doc.orders.map((o) => (
            <section key={o.id}>
              <strong>
                {o.number} / {o.supplier}
              </strong>
              <ul>
                {o.lines.map((l) => {
                  const item = doc.lines.find(
                    (i) => i.sourceLineId === l.sourceLineId,
                  )!;
                  return (
                    <li key={l.sourceLineId}>
                      {item.code} / {item.name} / {l.quantity}
                      {item.unit} / {t("누적 입고")} {l.received}
                    </li>
                  );
                })}
              </ul>
              <OrderReceiving
                source={doc}
                order={o}
                reload={source.reload}
                receiving={receiving}
              />
            </section>
          ))}
        </>
      )}
    </section>
  );
}
function Orders() {
  const { t } = useLanguage();
  const [page, setPage] = useState(1),
    [id, select] = useState("");
  const remote = useRemote<Catalog>(
    "/api/purchase-orders?page=" + page,
    usePurchaseExpiry(),
  );
  const receiving = useReceiptDrafts();
  const drafts = Object.values(receiving.entries);
  usePurchaseDraft({
    dirty: drafts.some((d) =>
      Boolean(d.command || d.itemId || d.location || d.quantity),
    ),
    busy: drafts.some((d) => d.busy),
    uncertain: drafts.some((d) => Boolean(d.command)),
    recovery: drafts
      .map((d) => [d.location, d.quantity].filter(Boolean).join(" / "))
      .filter(Boolean)
      .join("\n"),
  });
  const navigate = usePurchaseNavigation();
  function switchTo(next: string, nextPage = page) {
    if (next === id && nextPage === page) return;
    navigate(() => {
      receiving.discardInputs(id);
      select(next);
      setPage(nextPage);
    });
  }
  if (!remote.data) return <FetchState {...remote} />;
  return (
    <>
      <section className="inboxPanel">
        <h2>{t("승인된 구매요청")}</h2>
        {remote.data.rows.length ? (
          <ul>
            {remote.data.rows.map((r) => (
              <li key={r.id}>
                <ActionButton
                  aria-pressed={id === r.id}
                  onClick={() => switchTo(r.id)}
                >
                  {r.receipt} / {r.title} / {r.organization}
                </ActionButton>
              </li>
            ))}
          </ul>
        ) : (
          <p>{t("담당 범위의 승인된 요청이 없습니다.")}</p>
        )}
        {(page > 1 || remote.data.hasNext) && (
          <div className="inboxActions">
            <ActionButton
              disabled={page <= 1}
              onClick={() => switchTo("", page - 1)}
            >
              {t("이전")}
            </ActionButton>
            <span>{formatMessage(t("{0}쪽"), [page])}</span>
            <ActionButton
              disabled={!remote.data.hasNext}
              onClick={() => switchTo("", page + 1)}
            >
              {t("다음")}
            </ActionButton>
          </div>
        )}
      </section>
      {id && (
        <Allocate
          key={id}
          id={id}
          catalog={remote.data}
          receiving={receiving}
        />
      )}
    </>
  );
}
export default function Page() {
  return (
    <PurchaseShell
      currentHref="/purchase-orders"
      title="발주 대기"
      permission="purchase.order.create"
    >
      <Orders />
    </PurchaseShell>
  );
}
