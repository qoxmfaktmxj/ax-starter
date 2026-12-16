// 코딩 컨벤션 검사에 쓰는 순수 함수. 파일 읽기와 종료 코드는 check-conventions.ts가 맡는다.
import { posix } from "node:path";

export type Counts = Record<string, Record<string, number>>;

/** U+00B7 가운뎃점, U+2013 en dash, U+2014 em dash의 개수. */
export function forbiddenCharacters(text: string): number {
  return text.match(/[\u00B7\u2013\u2014]/g)?.length ?? 0;
}

const screens = "apps/web/app/";

/** 화면 폴더 이름. 앱 루트 파일, API 경로, 화면 밖 파일은 null이다. */
function screenOf(path: string): string | null {
  if (!path.startsWith(screens)) return null;
  const [screen, ...rest] = path.slice(screens.length).split("/");
  return rest.length && screen !== "api" ? screen : null;
}

const specifiers =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|@import\s+(?:url\(\s*)?)["']([^"']+)["']/g;

/** 화면 폴더의 파일이 다른 화면 폴더에서 가져오는 대상. "화면/경로" 형식으로 돌려준다. */
export function crossScreenImports(file: string, source: string): string[] {
  const own = screenOf(file);
  if (!own) return [];
  const found: string[] = [];
  for (const [, target] of source.matchAll(specifiers)) {
    const resolved = target.startsWith(".")
      ? posix.join(posix.dirname(file), target)
      : target.replace(/^@\//, "");
    const other = screenOf(resolved);
    if (other && other !== own) found.push(resolved.slice(screens.length));
  }
  return found;
}

const colorLiteral = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab)\(/g;
const allowedWidths = {
  "max-width": [660, 900, 1080],
  "min-width": [661, 901, 1081],
} as const;

/**
 * 토큰을 거치지 않은 값.
 * - raw-color: 색 리터럴. packages의 토큰 정의(--이름: 값)에서만 허용한다.
 * - z-index: 토큰이나 0, 1, -1이 아닌 값.
 * - breakpoint: @media의 폭이 660/900/1080(max), 661/901/1081(min)이 아닌 값.
 */
export function cssViolations(
  file: string,
  source: string,
): { rule: string; detail: string }[] {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const found: { index: number; rule: string; detail: string }[] = [];
  const tokenFile = file.startsWith("packages/");

  for (const match of css.matchAll(/([\w-]+)\s*:\s*([^;{}]+)(?=[;}])/g)) {
    const [, property, value] = match;
    if (!(tokenFile && property.startsWith("--")))
      for (const color of value.matchAll(colorLiteral))
        found.push({
          index: match.index + color.index,
          rule: "raw-color",
          detail: color[0],
        });
    if (
      property === "z-index" &&
      !/^(?:0|1|-1|auto|inherit)$/.test(value.trim()) &&
      !value.includes("var(--z-")
    )
      found.push({ index: match.index, rule: "z-index", detail: value.trim() });
  }

  for (const media of css.matchAll(/@media[^{]*/g))
    for (const width of media[0].matchAll(
      /(max-width|min-width)\s*:\s*(\d+)px/g,
    )) {
      const side = width[1] as keyof typeof allowedWidths;
      if (
        !(allowedWidths[side] as readonly number[]).includes(Number(width[2]))
      )
        found.push({
          index: media.index + width.index,
          rule: "breakpoint",
          detail: `${side}: ${width[2]}px`,
        });
    }

  return found
    .sort((a, b) => a.index - b.index)
    .map(({ rule, detail }) => ({ rule, detail }));
}

/** 기준선보다 늘어난 항목(over)과 줄어든 항목(under). */
export function compareWithBaseline(found: Counts, baseline: Counts) {
  const over: string[] = [];
  const under: string[] = [];
  const rules = new Set([...Object.keys(found), ...Object.keys(baseline)]);
  for (const rule of [...rules].sort()) {
    const now = found[rule] ?? {};
    const before = baseline[rule] ?? {};
    const files = new Set([...Object.keys(now), ...Object.keys(before)]);
    for (const file of [...files].sort()) {
      const [current, allowed] = [now[file] ?? 0, before[file] ?? 0];
      const line = `${rule} ${file}: ${current}건 (기준선 ${allowed}건)`;
      if (current > allowed) over.push(line);
      else if (current < allowed) under.push(line);
    }
  }
  return { over, under };
}
