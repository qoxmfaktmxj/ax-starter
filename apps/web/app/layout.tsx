import type { Metadata } from "next";
import { cookies } from "next/headers";
import {
  appearanceCookie,
  readAppearance,
} from "../../../packages/ui/appearance";
import { BRAND_NAME } from "../../../packages/core/brand";
import "../../../packages/ui/base.css";

export const metadata: Metadata = {
  title: `${BRAND_NAME} 그룹웨어`,
  description: "인사, 구매와 메일을 이용하는 그룹웨어",
};

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const { theme, mode, density } = readAppearance(
    (await cookies()).get(appearanceCookie)?.value,
  );
  return (
    <html
      lang="ko"
      data-theme={theme}
      data-mode={mode}
      data-density={density}
      data-ag-theme-mode={mode}
    >
      <body>{children}</body>
    </html>
  );
}
