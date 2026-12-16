// docs/CONVENTIONS.md의 규칙 중 ESLint로 볼 수 없는 것을 검사한다.
// 기존 위반은 scripts/conventions-baseline.json에 파일별 건수로 고정한다. 늘면 실패하고, 줄면 --update로 기준선을 낮춘다.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import {
  compareWithBaseline,
  crossScreenImports,
  cssViolations,
  forbiddenCharacters,
  type Counts,
} from "./conventions";

const baselinePath = "scripts/conventions-baseline.json";
const text = /\.(md|ts|tsx|mjs|css|json|rs|toml|sql|html|ya?ml|ps1|sh|svg)$/;
// 원본 그대로 둔 외부 파일은 금지 문자 검사에서 뺀다.
const vendored = /^apps\/web\/public\/draco\//;

const files = execFileSync(
  "git",
  ["ls-files", "--cached", "--others", "--exclude-standard"],
  { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
)
  .split("\n")
  .filter(Boolean);

const found: Counts = {};
const failures: string[] = [];
function count(rule: string, file: string, amount: number) {
  if (amount) (found[rule] ??= {})[file] = (found[rule][file] ?? 0) + amount;
}

for (const file of files) {
  if (!text.test(file)) continue;
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch {
    continue; // 색인에는 있지만 작업 폴더에서 지운 파일
  }
  if (!vendored.test(file)) {
    const characters = forbiddenCharacters(source);
    if (characters)
      failures.push(`forbidden-character ${file}: ${characters}건`);
  }
  if (/\.(ts|tsx|css)$/.test(file))
    count("cross-screen-import", file, crossScreenImports(file, source).length);
  if (/^(apps|packages)\/.*\.css$/.test(file))
    for (const { rule } of cssViolations(file, source)) count(rule, file, 1);
}

if (process.argv.includes("--update")) {
  const sorted = Object.fromEntries(
    Object.keys(found)
      .sort()
      .map((rule) => [
        rule,
        Object.fromEntries(
          Object.entries(found[rule]).sort(([a], [b]) => a.localeCompare(b)),
        ),
      ]),
  );
  writeFileSync(baselinePath, JSON.stringify(sorted, null, 2) + "\n");
}

const baseline: Counts = JSON.parse(readFileSync(baselinePath, "utf8"));
const { over, under } = compareWithBaseline(found, baseline);
failures.push(...over);
if (under.length)
  failures.push(
    ...under,
    "위반이 줄었다. `pnpm conventions --update`로 기준선을 낮춘다.",
  );

const total = (counts: Counts) =>
  Object.values(counts)
    .flatMap((byFile) => Object.values(byFile))
    .reduce((sum, value) => sum + value, 0);
if (failures.length) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else
  console.log(
    `Conventions passed for ${files.length} files (기준선에 남은 기존 위반 ${total(baseline)}건)`,
  );
