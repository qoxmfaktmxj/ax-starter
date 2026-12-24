"use client";

import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import type { ReactNode } from "react";
import { businessDate } from "@/packages/core/time-zone";
export const api = "/api/finance";
export const today = () => businessDate();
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
