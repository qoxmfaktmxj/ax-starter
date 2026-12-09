"use client";

import { useCallback, useId, useState, type FormEvent } from "react";
import type {
  MaintenanceAction,
  MaintenanceWorkspace,
  MaintenanceStatus,
} from "@/packages/contracts/maintenance";
import { DataGrid, type GridColumn } from "@/packages/grid/DataGrid";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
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
import "./maintenance.css";

const endpoint = "/api/maintenance";
const tabs = ["작업 접수/처리", "예방보전", "설비/이력"] as const;
type Tab = (typeof tabs)[number];
const actions: Record<Tab, MaintenanceAction[]> = {
  "작업 접수/처리": ["request", "assign", "start", "log", "close"],
  예방보전: ["plan", "schedule"],
  "설비/이력": ["equipment"],
};
const labels = {
  equipment: "설비 등록",
  plan: "예방보전 계획 등록",
  schedule: "예방보전 작업 생성",
  request: "서비스 접수",
  assign: "담당자 배정",
  start: "작업 시작",
  log: "작업 실적 등록",
  close: "작업 종료",
};
const stateActions: Partial<Record<MaintenanceAction, MaintenanceStatus[]>> = {
  assign: ["OPEN", "ASSIGNED"],
  start: ["ASSIGNED"],
  log: ["IN_PROGRESS"],
  close: ["IN_PROGRESS"],
};
const statuses = {
  OPEN: "접수",
  ASSIGNED: "배정",
  IN_PROGRESS: "진행 중",
  CLOSED: "종료",
};
const sources = { INTERNAL: "내부", CUSTOMER: "고객", PREVENTIVE: "예방보전" };

type Choice = { id: string; label: string };
function ChoiceField({
  label,
  choices,
  name,
  optional,
  value,
  onChange,
}: {
  label: string;
  choices: Choice[];
  name?: string;
  optional?: string;
  value?: string;
  onChange?: (value: string) => void;
}) {
  const id = useId();
  const { t } = useLanguage();
  return (
    <div className="workField">
      <label htmlFor={id}>{t(label)}</label>
      <select
        id={id}
        name={name}
        required={!optional}
        value={value}
        defaultValue={value === undefined ? "" : undefined}
        onChange={onChange && ((event) => onChange(event.target.value))}
      >
        <option value="" disabled={!optional}>
          {t(optional ?? "선택")}
        </option>
        {choices.map((choice) => (
          <option key={choice.id} value={choice.id}>
            {choice.label}
          </option>
        ))}
      </select>
    </div>
  );
}
const options = (rows: { id: string; code: string; name: string }[]) =>
  rows.map(({ id, code, name }) => ({ id, label: code + " / " + name }));

function Register({
  action,
  data,
  saved,
}: {
  action: MaintenanceAction;
  data: MaintenanceWorkspace;
  saved: () => void;
}) {
  const { t } = useLanguage();
  const mutation = useMutation();
  const [planId, setPlanId] = useState("");
  const [ticketId, setTicketId] = useState("");
  const [draft, setDraft] = useState("");
  usePurchaseDraft({
    dirty: Boolean(draft),
    busy: mutation.busy,
    recovery: draft,
  });
  const availablePlans = data.plans.filter((plan) => !plan.scheduled);
  const availableTickets = data.tickets.filter((ticket) =>
    stateActions[action]?.includes(ticket.status),
  );
  const plan = availablePlans.find((row) => row.id === planId);
  const ticket = availableTickets.find((row) => row.id === ticketId);
  const prerequisites = {
    equipment: true,
    plan: data.equipment.length > 0,
    schedule: availablePlans.length > 0,
    request: data.equipment.length > 0,
    assign: availableTickets.length > 0 && data.assignees.length > 0,
    start: availableTickets.length > 0,
    log: availableTickets.length > 0,
    close: availableTickets.length > 0,
  };
  const code = <TextField label="코드" name="code" maxLength={40} required />;
  const equipment = (
    <ChoiceField
      label="설비"
      name="equipmentId"
      choices={options(data.equipment)}
    />
  );
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    void mutation.run(async () => {
      await mutation.send(endpoint, {
        ...fields,
        orgId: data.orgId,
        action,
        ...(action === "plan" && { intervalDays: Number(fields.intervalDays) }),
        ...(action === "log" && { minutes: Number(fields.minutes) }),
        ...(action === "equipment" && { assetId: fields.assetId || undefined }),
        ...(action === "schedule" && { dueDate: plan?.dueDate }),
        ...(stateActions[action] && { rowVersion: ticket?.rowVersion }),
      });
      setDraft("");
      saved();
    });
  }
  if (!prerequisites[action])
    return (
      <p role="status">
        {t("등록에 필요한 기준정보 또는 처리할 내역이 없습니다.")}
      </p>
    );
  return (
    <form
      onSubmit={submit}
      onInput={(event) =>
        setDraft(
          JSON.stringify(Object.fromEntries(new FormData(event.currentTarget))),
        )
      }
    >
      <fieldset disabled={mutation.busy}>
        <legend>{t(labels[action])}</legend>
        <div className="maintenanceFields">
          {action === "equipment" && (
            <>
              {code}
              <TextField label="설비명" name="name" required maxLength={120} />
              <TextField
                label="설치 위치"
                name="location"
                required
                maxLength={120}
              />
              {data.assets.length > 0 && (
                <ChoiceField
                  label="고정자산"
                  name="assetId"
                  choices={options(data.assets)}
                  optional="연결 안 함"
                />
              )}
            </>
          )}
          {action === "plan" && (
            <>
              {code}
              {equipment}
              <TextField
                label="보전 작업명"
                name="title"
                required
                maxLength={120}
              />
              <TextField
                label="첫 예정일"
                name="dueDate"
                required
                type="date"
              />
              <TextField
                label="반복 주기(일)"
                name="intervalDays"
                required
                type="number"
                min={1}
                max={3650}
              />
            </>
          )}
          {action === "schedule" && (
            <ChoiceField
              label="예방보전 계획"
              name="planId"
              value={planId}
              onChange={setPlanId}
              choices={availablePlans.map((row) => ({
                id: row.id,
                label: row.code + " / " + row.title + " / " + row.dueDate,
              }))}
            />
          )}
          {action === "request" && (
            <>
              {code}
              {equipment}
              <ChoiceField
                label="접수 구분"
                name="source"
                choices={[
                  { id: "INTERNAL", label: t("내부") },
                  { id: "CUSTOMER", label: t("고객") },
                ]}
              />
              <TextField
                label="요청자"
                name="requester"
                required
                maxLength={120}
              />
              <TextField label="작업명" name="title" required maxLength={120} />
              <TextField
                label="요청 내용"
                name="description"
                required
                maxLength={500}
              />
            </>
          )}
          {stateActions[action] && (
            <ChoiceField
              label="작업"
              name="ticketId"
              value={ticketId}
              onChange={setTicketId}
              choices={availableTickets.map((row) => ({
                id: row.id,
                label: row.code + " / " + row.title,
              }))}
            />
          )}
          {action === "assign" && (
            <ChoiceField
              label="담당자"
              name="assigneeId"
              choices={options(data.assignees)}
            />
          )}
          {action === "log" && (
            <>
              <TextField
                label="작업 내용"
                name="note"
                required
                maxLength={500}
              />
              <TextField
                label="작업 시간(분)"
                name="minutes"
                required
                type="number"
                min={1}
                max={1440}
              />
            </>
          )}
          {action === "close" && (
            <TextField label="종료 결과" name="note" required maxLength={500} />
          )}
        </div>
        {mutation.error && (
          <p role="alert" className="inboxError">
            {t(mutation.error)}
          </p>
        )}
        <div>
          <ActionButton
            type="submit"
            primary
            pending={mutation.busy}
            pendingLabel={t("저장 중")}
          >
            {t(labels[action])}
          </ActionButton>
        </div>
      </fieldset>
    </form>
  );
}

function columns(entries: Record<string, string>): GridColumn[] {
  return Object.entries(entries).map(([field, label]) => ({
    field,
    label,
    kind: "text",
    editable: false,
    sortable: false,
  }));
}
function Table({
  title,
  fields,
  rows,
}: {
  title: string;
  fields: Record<string, string>;
  rows: { id: string }[];
}) {
  const { t } = useLanguage();
  const loadRows = useCallback(
    async (start: number, end: number) => ({
      rows: rows.slice(start, end),
      total: rows.length,
    }),
    [rows],
  );
  return (
    <GridPanel title={title}>
      {rows.length ? (
        <div className="workspaceGridArea maintenanceGrid">
          <DataGrid
            mode="browse"
            label={title}
            columns={columns(fields)}
            loadRows={loadRows}
            pageSize={10}
          />
        </div>
      ) : (
        <p className="maintenanceEmpty">{t("조회 결과가 없습니다.")}</p>
      )}
    </GridPanel>
  );
}

function Result({ data, tab }: { data: MaintenanceWorkspace; tab: Tab }) {
  const { t, dateFormat } = useLanguage();
  const [selected, setSelected] = useState("");
  const equipment = new Map(data.equipment.map((row) => [row.id, row.name]));
  const assignees = new Map(data.assignees.map((row) => [row.id, row.name]));
  const tickets = data.tickets.map((ticket) => ({
    ...ticket,
    equipment: equipment.get(ticket.equipmentId),
    assignee: ticket.assigneeId && assignees.get(ticket.assigneeId),
    sourceLabel: t(sources[ticket.source]),
    statusLabel: t(statuses[ticket.status]),
  }));
  if (tab === "예방보전")
    return (
      <Table
        title="예방보전 일정"
        fields={{
          code: "코드",
          equipment: "설비",
          title: "보전 작업명",
          dueDate: "다음 예정일",
          intervalDays: "반복 주기(일)",
          status: "상태",
        }}
        rows={data.plans.map((plan) => ({
          ...plan,
          equipment: equipment.get(plan.equipmentId),
          status: t(plan.scheduled ? "작업 생성" : "대기"),
        }))}
      />
    );

  if (tab === "작업 접수/처리")
    return (
      <>
        <Table
          title="작업 목록"
          fields={{
            code: "코드",
            sourceLabel: "접수 구분",
            equipment: "설비",
            title: "작업명",
            statusLabel: "상태",
            assignee: "담당자",
            dueDate: "예정일",
            requester: "요청자",
            description: "요청 내용",
          }}
          rows={tickets}
        />
      </>
    );

  const filtered = new Map(
    tickets
      .filter((ticket) => ticket.equipmentId === selected)
      .map((ticket) => [ticket.id, ticket]),
  );
  return (
    <>
      <Table
        title="설비 목록"
        fields={{
          code: "코드",
          name: "설비명",
          location: "설치 위치",
          assetCode: "고정자산",
        }}
        rows={data.equipment}
      />
      <section className="inboxPanel">
        <div className="maintenanceFields">
          <ChoiceField
            label="이력 조회 설비"
            choices={options(data.equipment)}
            value={selected}
            onChange={setSelected}
            optional="선택"
          />
        </div>
      </section>
      {selected && (
        <Table
          title="설비 이력"
          fields={{
            ticket: "작업",
            event: "처리",
            note: "내용",
            minutes: "작업 시간(분)",
            timestamp: "처리 시각",
          }}
          rows={data.logs
            .filter((log) => filtered.has(log.ticketId))
            .map((log) => ({
              ...log,
              ticket:
                filtered.get(log.ticketId)?.code +
                " / " +
                filtered.get(log.ticketId)?.title,
              event: t(labels[log.event]),
              minutes: log.minutes || "",
              timestamp: dateFormat.format(new Date(log.createdAt)),
            }))}
        />
      )}
    </>
  );
}

function Workbench() {
  const { t } = useLanguage();
  const unauthorized = usePurchaseExpiry();
  const navigate = usePurchaseNavigation();
  const [selection, setSelection] = useState("");
  const [tab, setTab] = useState<Tab>("작업 접수/처리");
  const [action, setAction] = useState<MaintenanceAction | null>(null);
  const [notice, setNotice] = useState(false);
  const remote = useRemote<MaintenanceWorkspace>(
    endpoint + (selection ? "?orgId=" + selection : ""),
    unauthorized,
  );
  const data = remote.data;
  if (!data) return <FetchState {...remote} />;
  function move(change: () => void) {
    navigate(() => {
      change();
      setNotice(false);
      setAction(null);
    });
  }
  return (
    <>
      <section className="inboxPanel">
        <div className="maintenanceFields">
          <ChoiceField
            label="조직"
            choices={data.organizations.map((org) => ({
              id: org.id,
              label: org.name,
            }))}
            value={data.orgId ?? ""}
            onChange={(id) => move(() => setSelection(id))}
          />
          <div>
            <ActionButton onClick={() => move(remote.reload)}>
              {t("새로고침")}
            </ActionButton>
          </div>
        </div>
        <nav className="inboxActions" aria-label={t("설비보전 업무")}>
          {tabs.map((label) => (
            <ActionButton
              key={label}
              aria-pressed={label === tab}
              primary={label === tab}
              onClick={() => {
                if (label !== tab) move(() => setTab(label));
              }}
            >
              {t(label)}
            </ActionButton>
          ))}
        </nav>
      </section>
      {data.orgId && (
        <>
          <section className="inboxPanel">
            <div className="inboxActions">
              {actions[tab].map((id) => (
                <ActionButton
                  key={id}
                  aria-pressed={action === id}
                  onClick={() =>
                    navigate(() => {
                      setAction(action === id ? null : id);
                      setNotice(false);
                    })
                  }
                >
                  {t(labels[id])}
                </ActionButton>
              ))}
            </div>
            {notice && <p role="status">{t("저장했습니다.")}</p>}
            {action && (
              <Register
                key={action}
                action={action}
                data={data}
                saved={() => {
                  setNotice(true);
                  setAction(null);
                  remote.reload();
                }}
              />
            )}
          </section>
          <Result key={data.orgId + tab} data={data} tab={tab} />
        </>
      )}
    </>
  );
}
export default function Page() {
  return (
    <PurchaseShell
      currentHref="/maintenance"
      title="설비보전/서비스"
      permission="maintenance.manage"
    >
      <Workbench />
    </PurchaseShell>
  );
}
