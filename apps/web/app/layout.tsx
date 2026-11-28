import { LanguageProvider } from "../../../packages/ui/i18n/LanguageProvider";
import {
  languageCookie,
  readLanguage,
} from "../../../packages/ui/i18n/language";
import type { Metadata } from "next";
import { cookies } from "next/headers";
import {
  appearanceCookie,
  readAppearance,
} from "../../../packages/ui/appearance";
import { BRAND_NAME } from "../../../packages/core/brand";
import "../../../packages/ui/base.css";

export async function generateMetadata(): Promise<Metadata> {
  const locale = readLanguage((await cookies()).get(languageCookie)?.value);
  return {
    title: `${BRAND_NAME} ${locale === "ko" ? "그룹웨어" : "Groupware"}`,
    description:
      locale === "ko"
        ? "인사, 구매와 메일을 이용하는 그룹웨어"
        : "Groupware for HR, purchasing and mail",
  };
}

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const preferences = await cookies();
  const language = readLanguage(preferences.get(languageCookie)?.value);
  const { theme, mode, density } = readAppearance(
    preferences.get(appearanceCookie)?.value,
  );
  return (
    <html
      lang={language}
      data-theme={theme}
      data-mode={mode}
      data-density={density}
      data-ag-theme-mode={mode}
    >
      <body>
        <LanguageProvider initial={language}>{children}</LanguageProvider>
      </body>
    </html>
  );
}
