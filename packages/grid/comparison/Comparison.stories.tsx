import { useState, type CSSProperties } from "react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { useLanguage } from "../../ui/i18n/LanguageProvider";
import { SelectField } from "../../ui/workspace/SelectField";
import { ActionButton, TextField } from "../../ui/workspace/Workspace";
import { WorkspaceIcon } from "../../ui/workspace/WorkspaceIcon";
import { OrgCombo, SampleGrid, units, type Assignment } from "./EmployeeSample";
import "./comparison.css";

const designs = [
  {
    id: "standard",
    ko: "표준 업무",
    en: "Standard",
    size: 36,
    height: 38,
    radius: 6,
    note: "중립 머리글과 가로선으로 행을 구분합니다. 여러 업무에 공통으로 쓰기 좋습니다.",
    english: "Neutral headers and horizontal rules for everyday use.",
  },
  {
    id: "ledger",
    ko: "고밀도 장부",
    en: "Ledger",
    size: 32,
    height: 28,
    radius: 3,
    note: "웹에서 사원 12명의 입사일, 이메일, 월급을 한 페이지에서 대조합니다.",
    english:
      "Compare hire dates, email addresses and salaries for 12 employees per page.",
  },
  {
    id: "people",
    ko: "사원 명부",
    en: "Directory",
    size: 44,
    height: 52,
    radius: 12,
    note: "이름과 상태를 강조합니다. 한 사람의 정보를 확인하기 편하지만 같은 높이에 보이는 행은 줄어듭니다.",
    english:
      "Prominent names and status labels, with fewer people visible at once.",
  },
  {
    id: "org",
    ko: "조직 탐색",
    en: "Organization",
    size: 36,
    height: 40,
    radius: 4,
    note: "조직 경로와 소속 열에 시선을 모읍니다. 본부 이름으로도 팀을 찾을 수 있습니다.",
    english:
      "The parent division and team are shown together. Search by either.",
  },
  {
    id: "review",
    ko: "변경 검토",
    en: "Review",
    size: 40,
    height: 44,
    radius: 6,
    note: "바뀐 항목에만 이전 값을 표시합니다. 저장하면 목록에 반영되고 취소하면 마지막 저장값으로 돌아갑니다.",
    english:
      "Only changed fields show previous values. Cancel restores the last saved values.",
  },
] as const;
const reference = {
  id: "reference",
  ko: "현재 기준",
  en: "Current",
  size: 36,
  height: 34,
  radius: 5,
  note: "현재 공통 선택 상자와 그리드입니다. 조직은 브라우저 기본 선택창을 사용합니다.",
  english: "The current components use a native select for the team.",
};
const variants = [...designs, reference];
type Design = (typeof variants)[number];
const original = { unit: units[0], position: "대리" };
const initial = { unit: units[0], position: "과장" };
const modes = [
  ["편집", "Edit"],
  ["오류", "Error"],
  ["저장 중", "Saving"],
  ["비활성", "Disabled"],
];

function Comparison({
  start = "all",
  normal,
}: {
  start?: string;
  normal: boolean;
}) {
  const { language, t } = useLanguage();
  const en = language === "en";
  const [active, select] = useState(start);
  const [mode, setMode] = useState(0);
  const [useCI, setUseCI] = useState(true);
  const [saved, store] = useState<Assignment>(original);
  const [input, update] = useState<Assignment>(initial);
  const [feedback, notify] = useState("");
  const expanded = active !== "all";
  const pending = mode === 2;
  const locked = pending || mode === 3;
  const draft = mode === 1 ? { ...input, position: "" } : input;
  const changed =
    Number(saved.unit !== draft.unit) +
    Number(saved.position !== draft.position.trim());
  const name = (d: Design) => (en ? d.en : d.ko);
  const number = (d: Design) => "0" + (variants.indexOf(d) + 1);
  const visible = expanded ? variants.filter((d) => d.id === active) : designs;

  function reset() {
    setMode(0);
    store(original);
    update(initial);
    notify("");
  }
  function edit(next: Assignment) {
    update(next);
    if (next.position.trim()) setMode(0);
    notify("");
  }
  function save() {
    if (!draft.position.trim()) {
      notify("");
      setMode(1);
      return;
    }
    const row = { ...draft, position: draft.position.trim() };
    store(row);
    update(row);
    notify(en ? "Saved in this preview" : "예시 목록에 저장했습니다.");
  }
  function preview(i: number) {
    setMode(i);
    notify("");
  }

  return (
    <main className="designLab" data-view={expanded ? "single" : "all"}>
      <header className="labHeader">
        <div>
          <h1>{en ? "Component comparison" : "컴포넌트 비교"}</h1>
          <p>
            {en
              ? "Saving updates all five previews. The data is fictional."
              : "조직과 직책을 바꾸고 저장하면 다섯 안의 가상 사원 목록에 함께 반영됩니다."}
          </p>
        </div>
        <div className="labActions">
          <div
            role="group"
            aria-label={en ? "Form state" : "입력 상태"}
            className="labModes"
          >
            {modes.map(([ko, english], i) => (
              <button
                key={ko}
                type="button"
                aria-pressed={i === mode}
                onClick={() => preview(i)}
              >
                {en ? english : ko}
              </button>
            ))}
          </div>
          <ActionButton onClick={reset} size="compact">
            <svg
              width="15"
              height="15"
              viewBox="0 0 20 20"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden="true"
            >
              <path d="M4 8a6.5 6.5 0 1 1 .3 5M4 3v5h5" />
            </svg>
            {t("초기화")}
          </ActionButton>
        </div>
      </header>
      <nav aria-label={en ? "Design" : "시안 선택"} className="labNav">
        <button aria-pressed={!expanded} onClick={() => select("all")}>
          <WorkspaceIcon name="layout" />
          {en ? "All five" : "5안 비교"}
        </button>
        {variants.map((d) => (
          <button
            key={d.id}
            aria-pressed={active === d.id}
            onClick={() => select(d.id)}
          >
            {d !== reference && <b>{number(d)}</b>}
            {name(d)}
          </button>
        ))}
      </nav>
      <div className="labSummary">
        <span>
          {en ? "Editing" : "수정 대상"} <strong>김서현</strong>{" "}
          <span>E1024</span>
        </span>
        <span role="status">
          {feedback ||
            (en
              ? changed === 1
                ? "1 changed field"
                : changed + " changed fields"
              : "변경 " + changed + "건")}
        </span>
      </div>
      {!expanded && (
        <div className="labLabels" aria-hidden="true">
          {(en
            ? [
                "Design",
                "Buttons",
                "Team combo box",
                "Job title input",
                "Saved data",
              ]
            : ["시안", "버튼", "조직 콤보", "직책 입력", "그리드 / 저장된 값"]
          ).map((label) => (
            <span key={label}>{label}</span>
          ))}
        </div>
      )}
      {visible.map((d) => (
        <section
          key={d.id}
          data-design={d.id}
          data-ci={d.id === "ledger" && useCI ? "original" : undefined}
          style={
            {
              "--sample-height": d.size + "px",
              "--grid-row-height": (normal ? 55 : d.height) + "px",
              "--radius-control": d.radius + "px",
            } as CSSProperties
          }
          className="sample"
          aria-label={name(d)}
        >
          <div className="sampleTitle">
            <h2>
              {d !== reference && <b>{number(d)}</b>}
              {name(d)}
            </h2>
            <small>
              {en ? "Input" : "입력"} {d.size}　{en ? "Row" : "행"}{" "}
              {normal ? 55 : d.height}
            </small>
            {expanded && <p>{en ? d.english : d.note}</p>}
            {expanded && d.id === "ledger" && (
              <div
                className="ledgerColors labModes"
                role="group"
                aria-label={en ? "Ledger palette" : "장부 색상"}
              >
                <button
                  type="button"
                  aria-pressed={useCI}
                  onClick={() => setUseCI(true)}
                >
                  {en ? "CI original" : "CI 원색"}
                </button>
                <button
                  type="button"
                  aria-pressed={!useCI}
                  onClick={() => setUseCI(false)}
                >
                  {en ? "Previous blend" : "기존 혼합색"}
                </button>
              </div>
            )}
          </div>
          <div className="sampleButtons">
            <ActionButton
              primary
              pending={pending}
              pendingLabel={t("저장 중")}
              disabled={locked || !changed || mode === 1}
              onClick={save}
            >
              {d.id === "standard" && <WorkspaceIcon name="edit" />}
              {d.id === "review" && changed > 0 && mode !== 1
                ? en
                  ? "Save " + changed
                  : changed + "건 저장"
                : t("저장")}
            </ActionButton>
            <ActionButton
              disabled={locked || !changed}
              onClick={() => {
                edit(saved);
                notify(en ? "Restored" : "마지막 저장값으로 돌아왔습니다.");
              }}
            >
              {t("취소")}
            </ActionButton>
          </div>
          <div className="sampleCombo">
            {d === reference ? (
              <SelectField
                label="조직"
                value={draft.unit.team}
                options={units.map((u) => ({ id: u.team, label: u.team }))}
                onChange={(team) =>
                  edit({ ...draft, unit: units.find((u) => u.team === team)! })
                }
                disabled={locked}
              />
            ) : (
              <OrgCombo
                variant={d.id}
                unit={draft.unit}
                change={(unit) => edit({ ...draft, unit })}
                disabled={locked}
              />
            )}
            {d.id === "org" && (
              <small>
                {draft.unit.division} / {draft.unit.team}
              </small>
            )}
            {d.id === "review" && saved.unit !== draft.unit && (
              <small>
                {saved.unit.team} → <strong>{draft.unit.team}</strong>
              </small>
            )}
          </div>
          <div className="sampleInput">
            <TextField
              label="직책"
              value={draft.position}
              disabled={locked}
              maxLength={50}
              error={
                mode === 1
                  ? en
                    ? "Enter a job title."
                    : "직책을 입력하세요."
                  : undefined
              }
              onChange={(e) => edit({ ...draft, position: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && changed)
                  save();
              }}
            />
            {d.id === "review" && saved.position !== draft.position.trim() && (
              <small>
                {draft.position.trim() ? (
                  <>
                    {saved.position} → <strong>{draft.position.trim()}</strong>
                  </>
                ) : (
                  <>
                    {en ? "Previous title" : "기존 직책"} {saved.position}
                  </>
                )}
              </small>
            )}
          </div>
          <div
            className="sampleGrid"
            data-team-change={draft.unit !== saved.unit}
            data-title-change={draft.position.trim() !== saved.position}
          >
            {expanded && (
              <small className="scrollHint">
                {en
                  ? "Scroll across for status and salary"
                  : "옆으로 밀어 상태와 월급 확인"}
              </small>
            )}
            <SampleGrid
              expanded={expanded}
              ledger={d.id === "ledger"}
              label={name(d) + " " + t("사원 목록")}
              saved={saved}
            />
          </div>
        </section>
      ))}
      <footer>
        {en
          ? "Sizes in px. Choose a design to test sorting, selection and paging."
          : "크기 단위는 px입니다. 상단에서 시안을 선택하면 전체 열과 행 선택, 페이지 이동을 확인할 수 있습니다."}
      </footer>
    </main>
  );
}

const meta = {
  title: "디자인 비교/업무 컴포넌트",
  parameters: { layout: "fullscreen", controls: { disable: true } },
  render: (_, ctx) => <Comparison normal={ctx.globals.density === "default"} />,
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;
export const 비교: Story = { name: "5안 한눈에 보기" };
function focused(d: Design): Story {
  return {
    name: d === reference ? d.ko : "0" + (variants.indexOf(d) + 1) + " " + d.ko,
    render: (_, ctx) => (
      <Comparison start={d.id} normal={ctx.globals.density === "default"} />
    ),
  };
}
export const 표준업무 = focused(designs[0]);
export const 고밀도장부 = focused(designs[1]);
export const 사원명부 = focused(designs[2]);
export const 조직탐색 = focused(designs[3]);
export const 변경검토 = focused(designs[4]);
export const 기준 = focused(reference);
