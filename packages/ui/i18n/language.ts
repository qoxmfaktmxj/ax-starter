export const languageCookie = "ax-language";
export type Language = "ko" | "en";
export function readLanguage(value?: string): Language {
  return value === "en" ? "en" : "ko";
}
