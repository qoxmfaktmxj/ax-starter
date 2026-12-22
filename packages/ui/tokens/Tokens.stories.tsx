/// <reference types="vite/client" />
import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  useLayoutEffect,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import density from "../density.css?raw";
import roles from "../semantic.css?raw";
import primitives from "./index.css?raw";
import workspace from "./workspace.css?raw";

// 토큰 이름은 CSS 원본에서 읽는다. 값을 이 파일에 복사하지 않는다.
const names = [
  ...new Set(
    [primitives, roles, workspace, density]
      .join("\n")
      .match(/--[\w-]+(?=\s*:)/g),
  ),
];

function read(name: string) {
  return getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
}

/** 어떤 색 표기든 화면에 칠해지는 sRGB 값으로 바꾼다. */
function paint(color: string): [number, number, number] {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, 1, 1);
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}
function resolved(name: string) {
  const probe = document.createElement("span");
  probe.style.color = `var(${name})`;
  document.body.append(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return paint(color);
}
const hex = (rgb: number[]) =>
  "#" + rgb.map((value) => value.toString(16).padStart(2, "0")).join("");
function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map((value) => {
    const channel = value / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(text: number[], surface: number[]) {
  const [light, dark] = [luminance(text), luminance(surface)].sort(
    (a, b) => b - a,
  );
  return (light + 0.05) / (dark + 0.05);
}

/** 도구 모음에서 브랜드나 명암을 바꾸면 다시 읽는다. */
function useTokens<T>(compute: () => T, key: string) {
  const [value, setValue] = useState<T | null>(null);
  // compute는 DOM만 읽는다. key가 바뀔 때만 다시 계산하면 된다.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => setValue(compute()), [key]);
  return value;
}

const cell: CSSProperties = {
  padding: "8px 12px",
  borderBottom: "1px solid var(--color-border)",
  textAlign: "start",
};
const code: CSSProperties = { fontFamily: "ui-monospace, monospace" };

const colorGroups: [string, (name: string) => boolean][] = [
  ["ISU CI 원색", (name) => name.startsWith("--brand-isu")],
  ["선택한 브랜드", (name) => name === "--ci-accent"],
  [
    "역할: 행동과 선택",
    (name) => /^--(color-(primary|action|link)|work-selection)/.test(name),
  ],
  [
    "역할: 바탕, 글자, 경계",
    (name) =>
      /^--color-(surface|canvas|text|border|control)/.test(name) &&
      !name.includes("login"),
  ],
  [
    "역할: 상태",
    (name) =>
      /^--(color-(success|warning|danger)|work-(positive|pending))/.test(name),
  ],
  ["중립 원색", (name) => name.startsWith("--neutral-")],
  ["상태 원색", (name) => name.startsWith("--status-")],
  [
    "로그인 화면",
    (name) => name.includes("login") && name.startsWith("--color-"),
  ],
  ["스크롤바", (name) => name.startsWith("--color-scrollbar")],
];

function Colors({ themeKey }: { themeKey: string }) {
  const values = useTokens(
    () =>
      Object.fromEntries(
        names
          .filter((name) => CSS.supports("color", read(name)))
          .map((name) => [name, hex(resolved(name))]),
      ),
    themeKey,
  );
  if (!values) return null;
  return (
    <div style={{ display: "grid", gap: 32 }}>
      {colorGroups.map(([title, belongs]) => (
        <section key={title}>
          <h2 style={{ margin: "0 0 12px", fontSize: 16 }}>{title}</h2>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))",
              gap: 12,
            }}
          >
            {Object.keys(values)
              .filter(belongs)
              .map((name) => (
                <figure key={name} style={{ margin: 0 }}>
                  <div
                    style={{
                      height: 56,
                      background: `var(${name})`,
                      border: "1px solid var(--color-border-strong)",
                      borderRadius: "var(--radius-control)",
                    }}
                  />
                  <figcaption style={{ marginTop: 4, fontSize: 12 }}>
                    <span style={code}>{name}</span>
                    <br />
                    {values[name]}
                  </figcaption>
                </figure>
              ))}
          </div>
        </section>
      ))}
    </div>
  );
}

const pairs: [string, string, string][] = [
  ["본문", "--color-text", "--color-surface"],
  ["보조 글자", "--color-text-muted", "--color-surface"],
  ["약한 면 위 글자", "--color-text-on-subtle", "--color-surface-subtle"],
  ["링크", "--color-link", "--color-surface"],
  ["주요 버튼", "--color-primary-ink", "--color-primary-fill"],
  ["주요 버튼 hover", "--color-primary-ink", "--color-primary-hover"],
  ["비활성 버튼과 입력", "--color-text-disabled", "--color-surface-disabled"],
  ["선택한 메뉴", "--color-link", "--work-selection"],
  ["표 머리글", "--grid-heading-text", "--grid-heading-surface"],
  ["표 선택 행", "--color-text", "--grid-selection"],
  ["오류 글자", "--color-danger", "--color-surface"],
  ["재직 배지", "--work-positive", "--work-positive-bg"],
  ["휴직 배지", "--work-pending", "--work-pending-bg"],
];

function Contrast({ themeKey }: { themeKey: string }) {
  const rows = useTokens(
    () =>
      pairs.map(([label, text, surface]) => ({
        label,
        text,
        surface,
        ratio: contrast(resolved(text), resolved(surface)),
      })),
    themeKey,
  );
  if (!rows) return null;
  return (
    <table style={{ borderCollapse: "collapse", width: "100%", maxWidth: 860 }}>
      <caption style={{ ...cell, border: 0 }}>
        글자와 배경의 대비. 기준은 4.5:1 이상이다. 도구 모음에서 브랜드와 명암을
        바꾸면 다시 계산한다.
      </caption>
      <thead>
        <tr>
          {["쓰임", "글자 / 배경 토큰", "보기", "대비", "판정"].map((head) => (
            <th key={head} scope="col" style={cell}>
              {head}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.label}>
            <th scope="row" style={cell}>
              {row.label}
            </th>
            <td style={{ ...cell, ...code, fontSize: 12 }}>
              {row.text}
              <br />
              {row.surface}
            </td>
            <td style={cell}>
              <span
                style={{
                  padding: "4px 10px",
                  color: `var(${row.text})`,
                  background: `var(${row.surface})`,
                  border: "1px solid var(--color-border)",
                }}
              >
                가나다 Abc 123
              </span>
            </td>
            <td style={{ ...cell, fontVariantNumeric: "tabular-nums" }}>
              {row.ratio.toFixed(2)}:1
            </td>
            <td style={cell}>{row.ratio >= 4.5 ? "통과" : "미달"}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Values({
  themeKey,
  match,
  sample,
}: {
  themeKey: string;
  match: RegExp;
  sample: (name: string, value: string) => ReactNode;
}) {
  const rows = useTokens(
    () =>
      names
        .filter((name) => match.test(name))
        .map((name) => [name, read(name)] as const),
    themeKey,
  );
  if (!rows) return null;
  return (
    <table style={{ borderCollapse: "collapse", width: "100%", maxWidth: 860 }}>
      <thead>
        <tr>
          {["토큰", "값", "보기"].map((head) => (
            <th key={head} scope="col" style={cell}>
              {head}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map(([name, value]) => (
          <tr key={name}>
            <th scope="row" style={{ ...cell, ...code, fontWeight: 400 }}>
              {name}
            </th>
            <td style={{ ...cell, fontSize: 12 }}>{value}</td>
            <td style={cell}>{sample(name, value)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const bar = (width: string, height = "12px"): CSSProperties => ({
  display: "block",
  width,
  height,
  background: "var(--color-action)",
});

const meta = { title: "기초 규칙/토큰" } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
const key = (globals: Record<string, unknown>) => JSON.stringify(globals);

export const 색: Story = {
  render: (_, { globals }) => <Colors themeKey={key(globals)} />,
};
export const 대비: Story = {
  render: (_, { globals }) => <Contrast themeKey={key(globals)} />,
};
export const 글자: Story = {
  render: (_, { globals }) => (
    <Values
      themeKey={key(globals)}
      match={/^--(font|line-height)-/}
      sample={(name) =>
        name.startsWith("--font-size") ? (
          <span style={{ fontSize: `var(${name})`, lineHeight: 1.2 }}>
            사원관리 Abc 123
          </span>
        ) : name.startsWith("--font-") ? (
          <span style={{ fontFamily: `var(${name})`, fontSize: 18 }}>
            사원관리 Employee 1,234,500
          </span>
        ) : null
      }
    />
  ),
};
export const 간격과크기: Story = {
  render: (_, { globals }) => (
    <Values
      themeKey={key(globals)}
      match={/^--(space|radius|control|grid-(row|header)-height|work-gap)/}
      sample={(name) =>
        name.startsWith("--radius") ? (
          <span
            style={{
              ...bar("56px", "32px"),
              borderRadius: `var(${name})`,
            }}
          />
        ) : name.startsWith("--space") || name === "--work-gap" ? (
          <span style={bar(`var(${name})`)} />
        ) : (
          <span style={bar("56px", `var(${name})`)} />
        )
      }
    />
  ),
};
export const 쌓임순서: Story = {
  render: (_, { globals }) => (
    <Values themeKey={key(globals)} match={/^--z-/} sample={() => null} />
  ),
};
