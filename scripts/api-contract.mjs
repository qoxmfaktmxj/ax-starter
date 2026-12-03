import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import openapiTS, { COMMENT_HEADER, astToString } from "openapi-typescript";
import { format } from "prettier";

const contract = JSON.parse(
  execFileSync(
    "cargo",
    ["run", "--locked", "--quiet", "-p", "ax-server", "--", "openapi"],
    { encoding: "utf8" },
  ),
);
const schema = COMMENT_HEADER + astToString(await openapiTS(contract));
const files = [
  [
    "packages/api-client/openapi.json",
    await format(JSON.stringify(contract), { parser: "json" }),
  ],
  [
    "packages/api-client/schema.d.ts",
    await format(schema, { parser: "typescript" }),
  ],
];
for (const [path, content] of files) {
  if (process.argv.includes("--check")) {
    if ((await readFile(path, "utf8")).replaceAll("\r\n", "\n") !== content)
      throw Error(path + " 재생성이 필요합니다.");
  } else {
    await writeFile(path, content);
  }
}
