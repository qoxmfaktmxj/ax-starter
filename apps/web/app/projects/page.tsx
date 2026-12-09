"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import type {
  ProjectsWorkspace,
  ProjectSummary,
  ProjectTask,
} from "@/packages/contracts/projects";
import { DataGrid, type GridColumn } from "@/packages/grid/DataGrid";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import {
  FetchState,
  PurchaseShell,
  useMutation,
} from "../purchasing/Workspace";
import "./projects.css";

const url = "/api/projects";
const labels = {
  project: "프로젝트 등록",
  task: "작업 등록",
  start: "작업 시작",
  finish: "작업 완료",
  time: "투입시간 등록",
};
const stages = { TODO: "대기", DOING: "진행", DONE: "완료" };
type FormAction = keyof typeof labels;
type Editor = { action: FormAction; task?: ProjectTask };
const fields: GridColumn[] = [
  { field: "title", label: "프로젝트", kind: "text", editable: false },
  { field: "owner", label: "책임자", kind: "text", editable: false },
  { field: "budget", label: "예산(KRW)", kind: "decimal", editable: false },
  {
    field: "actualCost",
    label: "실제원가(KRW)",
    kind: "decimal",
    editable: false,
  },
];

function ProjectForm({
  editor,
  data,
  project,
  close,
  saved,
}: {
  editor: Editor;
  data: ProjectsWorkspace;
  project: ProjectSummary | undefined;
  close: () => void;
  saved: (id: string) => void;
}) {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const mutation = useMutation();
  const [dirty, setDirty] = useState(false);
  const [recovery, setRecovery] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  usePurchaseDraft({ dirty, busy: mutation.busy, recovery });
  const { action, task } = editor;
  const transition = action === "start" || action === "finish";
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    void mutation.run(async () => {
      const result = await mutation.send<{ id: string }>(url, {
        ...values,
        orgId: data.orgId,
        projectId: project?.id,
        taskId: task?.id,
        rowVersion: task?.rowVersion,
        action: transition ? "status" : action,
        ...(transition
          ? { status: action === "start" ? "DOING" : "DONE" }
          : {}),
        ...(action === "time" ? { minutes: Number(values.minutes) } : {}),
      });
      saved(result.id);
    });
  }
  return (
    <section className="inboxPanel" aria-label={t(labels[action])}>
      <h2 ref={heading} tabIndex={-1}>
        {t(labels[action])}
      </h2>
      {task && <p>{task.title}</p>}
      {action === "finish" && (
        <p>{t("완료한 작업에는 투입시간을 더 등록할 수 없습니다.")}</p>
      )}
      {mutation.error && (
        <p className="inboxError" role="alert">
          {t(mutation.error)}
        </p>
      )}
      <form
        onSubmit={submit}
        onChange={(event) => {
          setDirty(true);
          setRecovery(
            Array.from(new FormData(event.currentTarget).values()).join(" / "),
          );
        }}
      >
        <fieldset disabled={mutation.busy}>
          {(action === "project" || action === "task") && (
            <TextField label="이름" name="title" maxLength={120} required />
          )}
          {!transition && (
            <label>
              {t(action === "time" ? "투입 사원" : "책임자")}
              <select
                name={action === "time" ? "employeeId" : "ownerId"}
                required
                defaultValue=""
              >
                <option value="" disabled>
                  {t("선택")}
                </option>
                {data.employees.map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.employeeNo} / {person.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {action === "project" && (
            <TextField
              label="예산(KRW)"
              name="budget"
              inputMode="numeric"
              pattern="0|[1-9][0-9]{0,14}"
              required
            />
          )}
          {action === "time" && (
            <>
              <TextField label="투입일" name="date" type="date" required />
              <TextField
                label="투입시간(분)"
                name="minutes"
                type="number"
                min={1}
                max={1440}
                step={1}
                required
              />
              <TextField
                label="시간당 원가(KRW)"
                name="hourlyRate"
                inputMode="numeric"
                pattern="0|[1-9][0-9]{0,14}"
                hint="투입시간에 비례해 계산하고 원 단위로 반올림합니다."
                required
              />
            </>
          )}
          <div className="inboxActions">
            <ActionButton onClick={() => navigate(close)}>
              {t("닫기")}
            </ActionButton>
            <ActionButton
              type="submit"
              primary
              pending={mutation.busy}
              pendingLabel={t("처리 중")}
            >
              {t(labels[action])}
            </ActionButton>
          </div>
        </fieldset>
      </form>
    </section>
  );
}

function ProjectGrid({
  projects,
  select,
}: {
  projects: ProjectSummary[];
  select: (id: string) => void;
}) {
  const load = useCallback(
    async (start: number, end: number) => ({
      rows: projects.slice(start, end),
      total: projects.length,
    }),
    [projects],
  );
  return (
    <GridPanel title="프로젝트 목록">
      <div className="workspaceGridArea projectsGrid">
        <DataGrid
          mode="browse"
          label="프로젝트 목록"
          columns={fields}
          loadRows={load}
          pageSize={30}
          singleSelection
          selectOnRowClick
          onSelectedIdsChange={(ids) => select(ids[0] ?? "")}
        />
      </div>
    </GridPanel>
  );
}

function ProjectDetail({
  detail,
  edit,
}: {
  detail: NonNullable<ProjectsWorkspace["detail"]>;
  edit: (value: Editor) => void;
}) {
  const { language, t } = useLanguage();
  const { project, tasks, time } = detail;
  const money = new Intl.NumberFormat(language === "ko" ? "ko-KR" : "en-US", {
    style: "currency",
    currency: "KRW",
  });
  return (
    <section className="inboxPanel" aria-label={project.title}>
      <h2>{project.title}</h2>
      <dl className="projectTotals">
        <div>
          <dt>{t("책임자")}</dt>
          <dd>{project.owner}</dd>
        </div>
        <div>
          <dt>{t("예산")}</dt>
          <dd>{money.format(BigInt(project.budget))}</dd>
        </div>
        <div>
          <dt>{t("실제원가")}</dt>
          <dd>{money.format(BigInt(project.actualCost))}</dd>
        </div>
        <div>
          <dt>{t("잔여 예산")}</dt>
          <dd>
            {money.format(BigInt(project.budget) - BigInt(project.actualCost))}
          </dd>
        </div>
        <div>
          <dt>{t("완료 작업")}</dt>
          <dd>
            {project.completed} / {project.tasks}
          </dd>
        </div>
        <div>
          <dt>{t("투입시간(분)")}</dt>
          <dd>{project.minutes.toLocaleString()}</dd>
        </div>
      </dl>
      <div className="inboxActions">
        <ActionButton primary onClick={() => edit({ action: "task" })}>
          {t(labels.task)}
        </ActionButton>
      </div>
      <section aria-label={t("작업")}>
        <h3>{t("작업")}</h3>
        {!tasks.length && <p>{t("등록된 작업이 없습니다.")}</p>}
        <ul className="projectTasks">
          {tasks.map((task) => (
            <li key={task.id}>
              <div>
                <strong>{task.title}</strong>
                <p>
                  {task.owner} / {t(stages[task.status])}
                </p>
                <p>
                  {t("투입시간(분)")} {task.minutes} / {t("실제원가")}{" "}
                  {money.format(BigInt(task.actualCost))}
                </p>
              </div>
              <div className="inboxActions">
                {task.status === "TODO" && (
                  <ActionButton onClick={() => edit({ action: "start", task })}>
                    {t(labels.start)}
                  </ActionButton>
                )}
                {task.status === "DOING" && (
                  <>
                    <ActionButton
                      onClick={() => edit({ action: "time", task })}
                    >
                      {t(labels.time)}
                    </ActionButton>
                    <ActionButton
                      onClick={() => edit({ action: "finish", task })}
                    >
                      {t(labels.finish)}
                    </ActionButton>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>
      {time.length > 0 && (
        <section aria-label={t("최근 투입시간 100건")}>
          <h3>{t("최근 투입시간 100건")}</h3>
          <ul className="projectLogs">
            {time.map((entry) => (
              <li key={entry.id}>
                {entry.date} / {entry.employee} /{" "}
                {tasks.find((task) => task.id === entry.taskId)?.title} /{" "}
                {entry.minutes} {t("분")} / {money.format(BigInt(entry.cost))}
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  );
}

function ProjectDesk() {
  const { t } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const [org, setOrg] = useState("");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  const [message, setMessage] = useState("");
  const query = `page=${page}${org ? "&orgId=" + org : ""}`;
  const remote = useRemote<ProjectsWorkspace>(url + "?" + query, unauthorized);
  const detail = useRemote<ProjectsWorkspace>(
    selected ? url + "?" + query + "&projectId=" + selected : null,
    unauthorized,
  );
  const data = remote.data;
  if (!data) return <FetchState {...remote} />;
  if (!data.orgId)
    return <p role="status">{t("프로젝트를 처리할 조직이 없습니다.")}</p>;
  const result = detail.data?.detail;
  if (editor)
    return (
      <ProjectForm
        editor={editor}
        data={data}
        project={result?.project}
        close={() => setEditor(null)}
        saved={(id) => {
          if (editor.action === "project") {
            setPage(1);
            setSelected(id);
          }
          setMessage("저장했습니다.");
          setEditor(null);
          remote.reload();
          detail.reload();
        }}
      />
    );
  return (
    <>
      {message && <p role="status">{t(message)}</p>}
      <div className="inboxActions">
        <label>
          {t("조직")}
          <select
            value={data.orgId}
            onChange={(event) => {
              setOrg(event.target.value);
              setPage(1);
              setSelected("");
              setMessage("");
            }}
          >
            {data.organizations.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <ActionButton
          primary
          disabled={!data.employees.length}
          onClick={() => setEditor({ action: "project" })}
        >
          {t(labels.project)}
        </ActionButton>
      </div>
      {!data.employees.length && (
        <p>{t("프로젝트 책임자로 지정할 재직 사원이 없습니다.")}</p>
      )}
      {data.projects.length ? (
        <ProjectGrid projects={data.projects} select={setSelected} />
      ) : (
        <p role="status">{t("등록된 프로젝트가 없습니다.")}</p>
      )}
      {(data.hasNext || page > 1) && (
        <nav aria-label={t("프로젝트 페이지")} className="inboxActions">
          <ActionButton
            disabled={page < 2}
            onClick={() => {
              setSelected("");
              setPage(page - 1);
            }}
          >
            {t("이전")}
          </ActionButton>
          <span>{page}</span>
          <ActionButton
            disabled={!data.hasNext}
            onClick={() => {
              setSelected("");
              setPage(page + 1);
            }}
          >
            {t("다음")}
          </ActionButton>
        </nav>
      )}
      {selected &&
        (result ? (
          <ProjectDetail detail={result} edit={setEditor} />
        ) : (
          <FetchState {...detail} />
        ))}
    </>
  );
}

export default function ProjectsPage() {
  return (
    <PurchaseShell
      title="프로젝트/원가관리"
      currentHref="/projects"
      permission="projects.manage"
    >
      <ProjectDesk />
    </PurchaseShell>
  );
}
