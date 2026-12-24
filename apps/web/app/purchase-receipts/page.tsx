"use client";
import { useCallback, useState } from "react";
import type { ReceiptRegister } from "@/packages/contracts/purchasing";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { platformApi } from "@/packages/api-client/client";
import { RequestFailure, useRemote } from "@/packages/ui/request";
import { PageShell, FetchState } from "../PageShell";
import { Pages } from "@/packages/ui/workspace/Pages";
function Register() {
  const { t, dateFormat } = useLanguage();
  const [page, setPage] = useState(1);
  const load = useCallback(
    async (signal: AbortSignal, onUnauthorized: () => void) => {
      const { data, error, response } = await platformApi.GET(
        "/api/purchase-receipts",
        {
          params: { query: { page } },
          signal,
        },
      );
      if (data) return data;
      if (response.status === 401 && !signal.aborted) onUnauthorized();
      throw new RequestFailure(
        error?.message ?? "요청을 처리하지 못했습니다.",
        response.status,
      );
    },
    [page],
  );
  const register = useRemote<ReceiptRegister>(load);
  if (!register.data) return <FetchState {...register} />;
  return (
    <section className="inboxPanel" aria-label={t("입고 장부")}>
      <ActionButton onClick={register.reload}>{t("새로고침")}</ActionButton>
      {register.data.rows.length ? (
        <ul className="inboxRows">
          {register.data.rows.map((row) => (
            <li key={row.id}>
              <strong>
                {row.code} / {row.name} / {row.quantity}
                {row.unit}
              </strong>
              <p>
                {row.number} / {row.organization} / {row.location}
              </p>
              <time dateTime={row.receivedAt}>
                {dateFormat.format(new Date(row.receivedAt))}
              </time>
            </li>
          ))}
        </ul>
      ) : (
        <p>{t("입고 내역이 없습니다.")}</p>
      )}
      <Pages page={page} hasNext={register.data.hasNext} change={setPage} />
    </section>
  );
}
export default function Page() {
  return (
    <PageShell
      currentHref="/purchase-receipts"
      title="입고 장부"
      permission="purchase.order.create"
    >
      <Register />
    </PageShell>
  );
}
