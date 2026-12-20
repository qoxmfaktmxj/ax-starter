import { describe, expect, it } from "vitest";
import {
  compareWithBaseline,
  crossScreenImports,
  cssViolations,
  forbiddenCharacters,
} from "../../scripts/conventions";

describe("금지 문자", () => {
  it("가운뎃점, en dash, em dash를 센다", () => {
    expect(forbiddenCharacters("가\u00B7나 1\u20132 a\u2014b")).toBe(3);
  });
  it("ASCII 하이픈, 쉼표, 슬래시는 허용한다", () => {
    expect(forbiddenCharacters("가, 나 / 1-2 - a")).toBe(0);
  });
});

describe("화면 간 import", () => {
  const file = "apps/web/app/payroll/page.tsx";
  it("다른 화면 폴더의 모듈과 CSS를 찾는다", () => {
    const source = `
      import { PurchaseShell } from "../purchasing/Workspace";
      import "../manufacturing/manufacturing.css";
      export { Table } from "@/apps/web/app/finance/controls";
      const later = () => import("../approvals/client");
    `;
    expect(crossScreenImports(file, source)).toEqual([
      "purchasing/Workspace",
      "manufacturing/manufacturing.css",
      "finance/controls",
      "approvals/client",
    ]);
  });
  it("같은 화면, 앱 루트 공용 파일, packages는 허용한다", () => {
    const source = `
      import { columns } from "./columns";
      import { Editor } from "./parts/Editor";
      import { useDiscardGuard } from "../useDiscardGuard";
      import { ActionButton } from "@/packages/ui/workspace/Workspace";
      import { useState } from "react";
    `;
    expect(crossScreenImports(file, source)).toEqual([]);
  });
  it("화면 안 하위 폴더에서도 자기 화면은 허용하고 다른 화면은 찾는다", () => {
    const nested = "apps/web/app/payroll/parts/Editor.tsx";
    expect(crossScreenImports(nested, `import "../payroll.css";`)).toEqual([]);
    expect(
      crossScreenImports(nested, `import { x } from "../../sales/x";`),
    ).toEqual(["sales/x"]);
  });
  it("화면 CSS의 @import도 검사한다", () => {
    expect(
      crossScreenImports(
        "apps/web/app/payroll/payroll.css",
        `@import "../my-requests/inbox.css";\n@import url("./local.css");`,
      ),
    ).toEqual(["my-requests/inbox.css"]);
  });
  it("화면 폴더 밖 파일과 API 경로는 대상이 아니다", () => {
    const source = `import { x } from "../web/app/payroll/page";`;
    expect(crossScreenImports("apps/web-portal/main.tsx", source)).toEqual([]);
    expect(
      crossScreenImports(
        "apps/web/app/api/employees/route.ts",
        `import { y } from "../../payroll/y";`,
      ),
    ).toEqual([]);
  });
});

describe("CSS 규칙", () => {
  const rules = (file: string, source: string) =>
    cssViolations(file, source).map(({ rule, detail }) => `${rule} ${detail}`);

  it("화면 CSS의 색 리터럴을 찾는다", () => {
    expect(
      rules(
        "apps/web/app/payroll/payroll.css",
        `.a { color: #1a2b3c; background: rgb(0 0 0 / 12%); }
         .b { --local: #fff; border-color: var(--color-border); }`,
      ),
    ).toEqual(["raw-color #1a2b3c", "raw-color rgb(", "raw-color #fff"]);
  });
  it("공통 CSS는 토큰 정의에서만 색 리터럴을 허용한다", () => {
    expect(
      rules(
        "packages/ui/tokens/index.css",
        `:root { --brand-isu-blue: #008fd4; --mix: color-mix(in srgb, #fff 10%, black); }`,
      ),
    ).toEqual([]);
    expect(
      rules("packages/ui/workspace/workspace.css", `.a { color: #000; }`),
    ).toEqual(["raw-color #000"]);
  });
  it("주석 안의 값은 무시한다", () => {
    expect(
      rules("apps/web/app/a/a.css", `/* color: #fff; z-index: 99 */ .a {}`),
    ).toEqual([]);
  });
  it("z-index는 토큰이나 0, 1, -1만 허용한다", () => {
    expect(
      rules(
        "apps/web/app/a/a.css",
        `.a { z-index: var(--z-modal); } .b { z-index: 1; } .c { z-index: -1 }
         .d { z-index: 30; } .e { z-index: calc(var(--z-modal) + 1); }`,
      ),
    ).toEqual(["z-index 30"]);
  });
  it("media query 폭은 정한 값만 허용한다", () => {
    expect(
      rules(
        "apps/web/app/a/a.css",
        `@media (max-width: 660px) {} @media (min-width: 901px) {}
         @media (max-width: 700px) {} @media (min-width:768px) and (max-width: 1080px) {}
         @container (max-width: 520px) {}`,
      ),
    ).toEqual(["breakpoint max-width: 700px", "breakpoint min-width: 768px"]);
  });
});

describe("기준선 비교", () => {
  const baseline = { "raw-color": { "a.css": 2, "b.css": 1 } };
  it("기준선보다 늘면 초과로 알린다", () => {
    expect(
      compareWithBaseline(
        { "raw-color": { "a.css": 3, "b.css": 1, "c.css": 1 } },
        baseline,
      ),
    ).toEqual({
      over: [
        "raw-color a.css: 3건 (기준선 2건)",
        "raw-color c.css: 1건 (기준선 0건)",
      ],
      under: [],
    });
  });
  it("기준선보다 줄면 갱신 대상으로 알린다", () => {
    expect(
      compareWithBaseline({ "raw-color": { "a.css": 2 } }, baseline),
    ).toEqual({ over: [], under: ["raw-color b.css: 0건 (기준선 1건)"] });
  });
  it("같으면 둘 다 비어 있다", () => {
    expect(compareWithBaseline(baseline, baseline)).toEqual({
      over: [],
      under: [],
    });
  });
});
