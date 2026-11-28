"use client";
import { useLanguage } from "../../../../packages/ui/i18n/LanguageProvider";

import { useCallback, useState } from "react";
import { exampleEducationCourses as courses } from "../../../../packages/contracts/education-requests";
import { Tabs } from "@base-ui/react/tabs";
import { ComponentCatalog } from "./ComponentCatalog";
import {
  ChangeReviewExample,
  CoursePickerExample,
  EducationRequestExample,
} from "./WorkflowExamples";
import { authClient } from "../../auth-client";
import {
  DataGrid,
  type GridColumn,
  type GridSort,
} from "../../../../packages/grid/DataGrid";
import {
  WorkspaceShell,
  ActionButton,
  GridLayout,
  GridPanel,
  TextField,
  SearchPanel,
  type MenuLayout,
} from "../../../../packages/ui/workspace/Workspace";
import {
  scopeLabel,
  useWorkspaceUser,
  type WorkspaceUser,
} from "../useWorkspaceUser";
import type { Permission } from "../../../../packages/core/authz";

type ExampleRow = { id: string; code: string; name: string };
type PanelData = {
  title: string;
  labels: [string, string];
  rows: ExampleRow[];
};
const descriptions = [
  "",
  "과정을 선택하면 교육 일정이 열립니다.",
  "과정을 선택하면 교육 일정과 신청자 목록이 열립니다.",
  "선택한 과정의 일정, 신청자, 준비 자료를 함께 비교합니다.",
];

function ExampleGrid({
  panel,
  onSelect,
  pageSize = 10,
}: {
  panel: PanelData;
  pageSize?: number;
  onSelect?: (ids: string[]) => void;
}) {
  const [first, second] = panel.labels;
  const columns: GridColumn[] = [
    { field: "code", label: first, kind: "text", editable: false },
    { field: "name", label: second, kind: "text", editable: false },
  ];
  const load = useCallback(
    async (start: number, end: number, sort: GridSort[]) => {
      const rows = panel.rows.slice();
      if (sort.length)
        rows.sort((a, b) => {
          for (const { field, direction } of sort) {
            const key = field === "code" ? "code" : "name";
            const result = a[key].localeCompare(b[key], "ko", {
              numeric: true,
            });
            if (result) return direction === "asc" ? result : -result;
          }
          return 0;
        });
      return { rows: rows.slice(start, end), total: rows.length };
    },
    [panel.rows],
  );
  return (
    <GridPanel title={panel.title}>
      <div className="workspaceGridArea">
        <DataGrid
          mode="browse"
          pageSize={pageSize}
          singleSelection
          label={panel.title}
          columns={columns}
          loadRows={load}
          onSelectedIdsChange={onSelect}
        />
      </div>
    </GridPanel>
  );
}
function CourseDetailTabs({
  course,
  panels,
}: {
  course: ExampleRow;
  panels: PanelData[];
}) {
  const { t } = useLanguage();
  return (
    <Tabs.Root className="courseDetailTabs" defaultValue={panels[0].title}>
      <h2>
        {course.code} / {course.name}
      </h2>
      <Tabs.List className="workExamples" aria-label={t("선택 과정 상세")}>
        {panels.map((panel) => (
          <Tabs.Tab key={panel.title} value={panel.title}>
            {t(panel.title)}
          </Tabs.Tab>
        ))}
      </Tabs.List>
      {panels.map((panel) => (
        <Tabs.Panel key={panel.title} value={panel.title}>
          <table aria-label={panel.title}>
            <thead>
              <tr>
                {panel.labels.map((label) => (
                  <th key={label} scope="col">
                    {t(label)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {panel.rows.map((item) => (
                <tr key={item.id}>
                  <th scope="row">{item.code}</th>
                  <td>{item.name}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Tabs.Panel>
      ))}
    </Tabs.Root>
  );
}

const permissionNames: Record<Permission, string> = {
  "mail.use": "메일 송수신",
  "education.submit": "교육 신청 상신",
  "approval.decide": "배정된 결재 처리",
  "purchase.request": "구매요청 작성",
  "purchase.order.create": "발주 초안 생성",
  "approval.policy.manage": "결재선 관리",
  "education.draft": "교육 신청 초안",
  "org.manage": "인사/조직 기준정보 관리",
  "emp.read": "사원 조회",
  "emp.create": "사원 추가",
  "emp.update": "사원 수정",
  "emp.delete": "사원 삭제",
  "emp.export": "명부 출력",
  "file.upload": "첨부 업로드",
  "file.download": "첨부 다운로드",
  "file.delete": "첨부 삭제",
  "audit.read": "감사 기록 조회",
};
function PermissionSummary({ me }: { me: WorkspaceUser }) {
  const { t } = useLanguage();
  return (
    <div className="workReading">
      <section>
        <h2>{t("사용할 수 있는 기능")}</h2>
        <p>
          {t("조회 범위는")} {t(scopeLabel(me.dataScope))}
          {t("입니다.")}
        </p>
        <ul>
          {me.permissions.map((p) => (
            <li key={p}>{t(permissionNames[p] ?? p)}</li>
          ))}
        </ul>
      </section>
      <section>
        <h2>{t("사원 필드 권한")}</h2>
        <table>
          <caption>{t("현재 계정의 항목별 권한")}</caption>
          <thead>
            <tr>
              {["항목", "조회", "수정", "출력"].map((h) => (
                <th scope="col" key={t(h)}>
                  {t(h)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(["salary", "contact"] as const).map((group) => (
              <tr key={group}>
                <th scope="row">
                  {group === "salary" ? t("급여") : t("연락처")}
                </th>
                {(["read", "write", "export"] as const).map((op) => (
                  <td key={op}>
                    {me.fields[group]?.[op] ? t("허용") : t("제한")}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}

type ExampleSettings = { title: string; pageSize: number };
function SettingsExample({
  value,
  onApply,
}: {
  value: ExampleSettings;
  onApply: (settings: ExampleSettings) => void;
}) {
  const { t } = useLanguage();
  const [title, setTitle] = useState(value.title);
  const [pageSize, setPageSize] = useState(value.pageSize);
  const [error, setError] = useState("");
  return (
    <form
      className="workReading workSettings"
      aria-label={t("템플릿 표시 설정")}
      onSubmit={(event) => {
        event.preventDefault();
        if (!title.trim()) {
          setError("목록 제목을 입력하세요.");
          return;
        }
        onApply({ title: title.trim(), pageSize });
      }}
    >
      <h2>{t("템플릿 표시 설정")}</h2>
      <p>{t("이 탭에서 보는 예시 목록에 적용합니다.")}</p>
      <TextField
        label={t("목록 제목")}
        value={title}
        maxLength={35}
        hint={t("최대 35자")}
        error={error}
        onChange={(e) => {
          setTitle(e.target.value);
          setError("");
        }}
      />
      <label>
        {t("페이지당 행 수")}
        <select
          value={pageSize}
          onChange={(e) => setPageSize(Number(e.target.value))}
        >
          {[10, 20, 50].map((n) => (
            <option key={n} value={n}>
              {n}
              {t("행")}
            </option>
          ))}
        </select>
      </label>
      <ActionButton primary type="submit">
        {t("목록에 적용")}
      </ActionButton>
    </form>
  );
}

export default function DesignSystemPage() {
  const { t } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  const [layout, setLayout] = useState<MenuLayout>("side");
  const [section, setSection] = useState("templates");
  const [count, setCount] = useState(1);
  const [view, setView] = useState<
    | "grids"
    | "permissions"
    | "settings"
    | "tabs"
    | "picker"
    | "compare"
    | "request"
  >("grids");
  const [draft, setDraft] = useState("");
  const [rows, setRows] = useState(courses);
  const [selected, setSelected] = useState<string | null>(null);
  const [settings, setSettings] = useState<ExampleSettings>({
    title: "교육 과정",
    pageSize: 10,
  });
  const [revision, setRevision] = useState(0);
  if (authError || !me)
    return (
      <main className="workspaceAuth">
        <p role={authError ? "alert" : "status"}>
          {t(authError) || t("업무 권한을 확인하고 있습니다.")}
        </p>
        {authError && <a href="/login">{t("로그인으로 이동")}</a>}
      </main>
    );
  const showingList = view === "grids" || view === "tabs";
  const course = rows.find((item) => item.id === selected);
  const details: PanelData[] = [
    {
      title: "교육 일정",
      labels: ["회차", "내용"],
      rows: ["오전 강의", "오후 실습"].map((name, i) => ({
        id: String(i),
        code: String(i + 1),
        name,
      })),
    },
    {
      title: "신청자",
      labels: ["접수 번호", "이름"],
      rows: ["가상 신청자 A", "가상 신청자 B"].map((name, i) => ({
        id: String(i),
        code: course?.code + "-" + (i + 1),
        name,
      })),
    },
    {
      title: "준비 자료",
      labels: ["구분", "자료명"],
      rows: [
        { id: "guide", code: "안내", name: (course?.name ?? "") + " 안내서" },
      ],
    },
  ];
  return (
    <WorkspaceShell
      layout={layout}
      scopeLabel={t(scopeLabel(me.dataScope))}
      onSignOut={() =>
        void authClient.signOut().then(() => window.location.assign("/login"))
      }
      menu={[
        ...(me.permissions.includes("emp.read")
          ? [
              {
                label: "사원관리",
                icon: "people" as const,
                onSelect: () => window.location.assign("/employees"),
              },
            ]
          : []),
        ...(me.permissions.includes("emp.read")
          ? [
              {
                label: "인사/조직",
                icon: "user" as const,
                onSelect: () => window.location.assign("/organization"),
              },
            ]
          : []),
        ...(me.permissions.includes("education.draft")
          ? [
              {
                label: "내 신청함",
                icon: "inbox" as const,
                onSelect: () => window.location.assign("/my-requests"),
              },
            ]
          : []),
        ...(me.permissions.includes("approval.decide")
          ? [
              {
                label: "내 결재함",
                icon: "inbox" as const,
                onSelect: () => window.location.assign("/approvals"),
              },
            ]
          : []),
        ...(me.permissions.includes("audit.read")
          ? [
              {
                label: "감사 기록",
                icon: "audit" as const,
                onSelect: () => window.location.assign("/audit"),
              },
            ]
          : []),
        {
          label: "디자인 시스템",
          icon: "layout",
          active: true,
          onSelect: () => {
            setSection("templates");
            if (!showingList) setSelected(null);
            setView("grids");
          },
        },
      ]}
    >
      <Tabs.Root
        className="workspaceMain workCatalog"
        value={section}
        onValueChange={(value) => {
          setSection(String(value));
          setSelected(null);
        }}
      >
        <header className="workspaceHeader">
          <h1>{t("디자인 시스템")}</h1>
          <label className="workMenuChoice">
            {t("메뉴 배치")}
            <select
              value={layout}
              onChange={(e) => setLayout(e.target.value as MenuLayout)}
            >
              <option value="side">{t("A. 왼쪽 메뉴")}</option>
              <option value="top">{t("B. 상단 메뉴")}</option>
            </select>
          </label>
        </header>
        <Tabs.List className="workExamples" aria-label={t("디자인 시스템")}>
          <Tabs.Tab value="templates">{t("화면 템플릿")}</Tabs.Tab>
          <Tabs.Tab value="components">{t("컴포넌트")}</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="components">
          <ComponentCatalog />
        </Tabs.Panel>
        <Tabs.Panel value="templates">
          <nav className="templateChoices" aria-label={t("화면 유형")}>
            <div role="group" aria-label={t("목록 배치")}>
              <span>{t("목록 배치")}</span>
              {[1, 2, 3, 4].map((n) => (
                <button
                  key={n}
                  aria-pressed={view === "grids" && count === n}
                  onClick={() => {
                    if (!showingList) setSelected(null);
                    setView("grids");
                    setCount(n);
                  }}
                >
                  {t("그리드")} {n}
                  {t("개")}
                </button>
              ))}
              <button
                aria-pressed={view === "tabs"}
                onClick={() => {
                  if (!showingList) setSelected(null);
                  setView("tabs");
                }}
              >
                {t("목록과 상세 탭")}
              </button>
            </div>
            <div role="group" aria-label={t("입력과 검토")}>
              <span>{t("입력과 검토")}</span>
              {(
                [
                  ["settings", "입력 폼"],
                  ["picker", "선택 팝업"],
                  ["compare", "변경 비교"],
                  ["request", "교육 신청서"],
                  ["permissions", "내 권한"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  aria-pressed={view === value}
                  onClick={() => setView(value)}
                >
                  {t(label)}
                </button>
              ))}
            </div>
          </nav>
          {view === "settings" ? (
            <SettingsExample
              value={settings}
              onApply={(value) => {
                setSettings(value);
                setSelected(null);
                setView("grids");
                setRevision((v) => v + 1);
              }}
            />
          ) : view === "picker" ? (
            <CoursePickerExample courses={courses} />
          ) : view === "compare" ? (
            <ChangeReviewExample />
          ) : view === "request" ? (
            <EducationRequestExample courses={courses} />
          ) : view === "permissions" ? (
            <PermissionSummary me={me} />
          ) : (
            <>
              <p className="workTemplateNote">
                {t("교육 업무 예시 데이터입니다.")}{" "}
                {view === "tabs"
                  ? t("과정을 선택한 뒤 상세 탭을 전환하세요.")
                  : descriptions[count - 1]}
              </p>
              <SearchPanel
                aria-label={t("예시 과정 검색")}
                onSubmit={(e) => {
                  e.preventDefault();
                  setRows(
                    courses.filter(
                      (c) =>
                        c.name.includes(draft.trim()) ||
                        c.code.includes(draft.trim()),
                    ),
                  );
                  setSelected(null);
                  setRevision((v) => v + 1);
                }}
              >
                <TextField
                  label={t("교육 과정")}
                  value={draft}
                  placeholder={t("과정명 또는 코드")}
                  onChange={(e) => setDraft(e.target.value)}
                />
              </SearchPanel>
              <GridLayout>
                <ExampleGrid
                  key={revision}
                  pageSize={settings.pageSize}
                  panel={{
                    title: settings.title,
                    labels: ["과정 코드", "과정명"],
                    rows,
                  }}
                  onSelect={(ids) => setSelected(ids[0] ?? null)}
                />
                {view === "tabs" ? (
                  course ? (
                    <CourseDetailTabs
                      key={course.id}
                      course={course}
                      panels={details}
                    />
                  ) : (
                    <GridPanel title={t("과정 상세")}>
                      <p className="workEmpty">
                        {t("교육 과정에서 행을 선택하세요.")}
                      </p>
                    </GridPanel>
                  )
                ) : (
                  details.slice(0, count - 1).map((panel) =>
                    course ? (
                      <ExampleGrid
                        key={course.id + panel.title}
                        panel={{
                          ...panel,
                          title: course.code + " " + panel.title,
                        }}
                      />
                    ) : (
                      <GridPanel key={panel.title} title={panel.title}>
                        <p className="workEmpty">
                          {t("교육 과정에서 행을 선택하세요.")}
                        </p>
                      </GridPanel>
                    ),
                  )
                )}
              </GridLayout>
            </>
          )}
        </Tabs.Panel>
      </Tabs.Root>
    </WorkspaceShell>
  );
}
