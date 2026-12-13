"use client";
import {
  createContext,
  useContext,
  useMemo,
  useId,
  useState,
  type ReactNode,
} from "react";
import { BRAND_NAME } from "../../core/brand";
import { businessTimeZone } from "../../core/time-zone";
import english from "./en.json";
import { businessMessages } from "./business-messages";
import { languageCookie, type Language } from "./language";

const messages: Readonly<Record<string, string>> = {
  ...businessMessages,
  ...english,
};
const original = (text: string) => text;
const translated = (text: string) =>
  Object.hasOwn(messages, text) ? messages[text] : text;
export function formatMessage(
  pattern: string,
  values: readonly (string | number)[],
) {
  return pattern.replace(/\{(\d+)\}/g, (match, index) =>
    String(values[Number(index)] ?? match),
  );
}
const dateFormats = {
  ko: new Intl.DateTimeFormat("ko-KR", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: businessTimeZone,
  }),
  en: new Intl.DateTimeFormat("en-US", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: businessTimeZone,
  }),
};
type Preferences = {
  language: Language;
  t: (text: string) => string;
  change: (next: Language) => void;
  temporary: boolean;
  dateFormat: Intl.DateTimeFormat;
};
const Context = createContext<Preferences | null>(null);

export function LanguageProvider({
  initial,
  children,
}: {
  initial: Language;
  children: ReactNode;
}) {
  const [language, setLanguage] = useState(initial);
  const [temporary, setTemporary] = useState(false);
  const value = useMemo(
    () => ({
      language,
      dateFormat: dateFormats[language],
      t: language === "en" ? translated : original,
      temporary,
      change(next: Language) {
        setLanguage(next);
        document.documentElement.lang = next;
        document.title =
          BRAND_NAME + (next === "en" ? " Groupware" : " 그룹웨어");
        const pair = languageCookie + "=" + next;
        try {
          document.cookie =
            pair +
            "; Path=/; Max-Age=31536000; SameSite=Lax" +
            (location.protocol === "https:" ? "; Secure" : "");
          setTemporary(!document.cookie.split("; ").includes(pair));
        } catch {
          setTemporary(true);
        }
      },
    }),
    [language, temporary],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
export function useLanguage() {
  const value = useContext(Context);
  if (!value) throw new Error("LanguageProvider is required");
  return value;
}

export function LanguageSelect() {
  const { language, change, temporary, t } = useLanguage();
  const id = useId();
  return (
    <div className="axLanguage">
      <fieldset className="axLanguageChoices">
        <legend>{t("언어")}</legend>
        {(["ko", "en"] as const).map((code) => (
          <label key={code} lang={code}>
            <input
              type="radio"
              name={id}
              checked={language === code}
              onChange={() => change(code)}
            />
            {code === "ko" ? "한국어" : "English"}
          </label>
        ))}
      </fieldset>
      {temporary && (
        <small role="status">
          {t("쿠키를 저장할 수 없어 현재 화면에만 적용했습니다.")}
        </small>
      )}
    </div>
  );
}
