export const appearanceCookie = "ax-appearance";

export function readMenuLayout() {
  return typeof document !== "undefined" &&
    document.cookie.split("; ").includes("ax-menu=top")
    ? "top"
    : "side";
}

export const brandLabels = {
  isu: "이수 블루",
  "isu-green": "이수 그린",
  "isu-gold": "이수 골드",
  black: "블랙",
} as const;

export type Appearance = {
  theme: keyof typeof brandLabels;
  mode: "light" | "dark";
  density: "default" | "compact";
};

function isBrand(value?: string): value is Appearance["theme"] {
  return value !== undefined && Object.hasOwn(brandLabels, value);
}

export function readAppearance(value?: string): Appearance {
  const [savedTheme, mode, density = "compact", ...rest] =
    value?.split(".") ?? [];
  const theme = savedTheme === "cobalt" ? "isu" : savedTheme;
  if (
    isBrand(theme) &&
    (mode === "light" || mode === "dark") &&
    (density === "default" || density === "compact") &&
    rest.length === 0
  )
    return { theme, mode, density };
  return { theme: "isu", mode: "light", density: "compact" };
}
