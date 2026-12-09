"use client";

import {
  useLanguage,
  formatMessage,
} from "@/packages/ui/i18n/LanguageProvider";
import type { ReactNode } from "react";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
export const api = "/api/finance";
export const today = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul" }).format(
    new Date(),
  );
export const amount = (value: string) => BigInt(value).toLocaleString("ko-KR");

export function Table({
  headers,
  children,
}: {
  headers: string[];
  children: ReactNode;
}) {
  const { t } = useLanguage();
  return (
    <div className="financeTable" tabIndex={0}>
      <table>
        <thead>
          <tr>
            {headers.map((label) => (
              <th scope="col" key={label}>
                {t(label)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function Pages({
  page,
  hasNext,
  change,
}: {
  page: number;
  hasNext: boolean;
  change: (page: number) => void;
}) {
  const { t } = useLanguage();
  if (page === 1 && !hasNext) return null;
  return (
    <div className="inboxActions">
      <ActionButton onClick={() => change(page - 1)} disabled={page === 1}>
        {t("이전")}
      </ActionButton>
      <span>{formatMessage(t("{0}쪽"), [page])}</span>
      <ActionButton onClick={() => change(page + 1)} disabled={!hasNext}>
        {t("다음")}
      </ActionButton>
    </div>
  );
}
