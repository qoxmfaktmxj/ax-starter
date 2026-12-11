"use client";
import { useCallback, useState, type FormEvent } from "react";
import type {
  OrgChart,
  ReorganizationChange,
  ReorganizationChangeKind,
  ReorganizationDetail,
  ReorganizationDirectory,
  ReorganizationStatus,
} from "@/packages/contracts/reorganization";
import { DataGrid, type GridColumn } from "@/packages/grid/DataGrid";
import {
  formatMessage,
  useLanguage,
} from "@/packages/ui/i18n/LanguageProvider";
import {
  ActionButton,
  GridPanel,
  TextField,
} from "@/packages/ui/workspace/Workspace";
import { useRemote } from "../approvals/client";
import { clientUuid } from "../clientUuid";
import {
  usePurchaseDraft,
  usePurchaseExpiry,
  usePurchaseNavigation,
} from "../purchasing/PurchaseNavigation";
import { FetchState, useMutation } from "../purchasing/Workspace";
import { OrgChartTree } from "./OrgChartTree";

const api = "/api/org-master/reorganizations";
const kindLabels: Record<ReorganizationChangeKind, string> = {
  CREATE: "신설",
  RENAME: "이름 변경",
  MOVE: "상위 이동",
  CLOSE: "폐지",
  ASSIGN: "사원 이동",
};
const statusLabels: Record<ReorganizationStatus, string> = {
  DRAFT: "작성 중",
  CONFIRMED: "예약",
  APPLIED: "적용",
  CANCELLED: "취소",
  FAILED: "적용 실패",
};
const column = (field: string, label: string): GridColumn => ({
  field,
  label,
  kind: "text",
  editable: false,
  sortable: false,
});
const nextDay = (day: string) =>
  new Date(Date.parse(day + "T00:00:00Z") + 86400000)
    .toISOString()
    .slice(0, 10);

export function Reorganizations() {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const remote = useRemote<ReorganizationDirectory>(
    api + (selected ? "?id=" + selected : ""),
    usePurchaseExpiry(),
  );
  const data = remote.data;
  if (!data) return <FetchState {...remote} />;
  const plan = data.selected;
  function choose(id: string | null) {
    if (id !== selected)
      navigate(() => {
        setNotice("");
        setSelected(id);
      });
  }
  return (
    <>
      {notice && (
        <p className="inboxNotice" role="status">
          {t(notice)}
        </p>
      )}
      <div className="orgMasterColumns">
        <GridPanel title="조직개편안 목록">
          <div className="orgMasterForm">
            <ActionButton
              disabled={selected === null}
              onClick={() => choose(null)}
            >
              {t("새 개편안")}
            </ActionButton>
          </div>
          {data.plans.length ? (
            <ul className="orgMasterTree">
              {data.plans.map((row) => (
                <li key={row.id}>
                  <button
                    type="button"
                    className="orgMasterBranch"
                    aria-pressed={row.id === selected}
                    onClick={() => choose(row.id)}
                  >
                    <strong>{row.title}</strong>
                    <span>{row.effectiveOn}</span>
                    <span>{t(statusLabels[row.status])}</span>
                    <span>
                      {formatMessage(t("변경 {0}건"), [row.changeCount])}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="orgMasterMessage">
              {t("등록된 조직개편안이 없습니다.")}
            </p>
          )}
        </GridPanel>
        <PlanEditor
          key={(plan?.id ?? "new") + ":" + (plan?.rowVersion ?? 0)}
          plan={plan}
          data={data}
          saved={(id, message) => {
            setNotice(message);
            if (id === selected) remote.reload();
            else setSelected(id);
          }}
        />
      </div>
      {plan && <Review plan={plan} />}
    </>
  );
}

function PlanEditor({
  plan,
  data,
  saved,
}: {
  plan: ReorganizationDetail | null;
  data: ReorganizationDirectory;
  saved: (id: string, message: string) => void;
}) {
  const { t } = useLanguage();
  const editable = !plan || plan.status === "DRAFT";
  const [title, setTitle] = useState(plan?.title ?? "");
  const [effectiveOn, setEffectiveOn] = useState(
    plan?.effectiveOn ?? nextDay(data.today),
  );
  const [reasonId, setReasonId] = useState(plan?.reasonId ?? "");
  const [changes, setChanges] = useState(plan?.changes ?? []);
  const [labels, setLabels] = useState(
    () =>
      new Map(
        (plan?.changes ?? []).flatMap((change, index) =>
          change.kind === "ASSIGN"
            ? [[change.employeeId, plan?.diff[index]?.target ?? ""] as const]
            : [],
        ),
      ),
  );
  const [dirty, setDirty] = useState(false);
  const write = useMutation();
  usePurchaseDraft({ dirty, busy: write.busy });
  const chart = useRemote<OrgChart>(
    effectiveOn ? "/api/org-master/chart?asOf=" + effectiveOn : null,
    usePurchaseExpiry(),
  );
  const created = changes.flatMap((change) =>
    change.kind === "CREATE"
      ? [{ id: change.orgId, code: change.code, name: change.name }]
      : [],
  );
  const closing = new Set(
    changes.flatMap((change) =>
      change.kind === "CLOSE" ? [change.orgId] : [],
    ),
  );
  const departments = [...(chart.data?.departments ?? []), ...created];
  const names = new Map(departments.map((row) => [row.id, row.name]));
  const targets = departments.filter((row) => !closing.has(row.id));
  const hasMoves = changes.some((change) => change.kind === "ASSIGN");

  function edit(next: ReorganizationChange[]) {
    setChanges(next);
    setDirty(true);
  }
  function describe(change: ReorganizationChange) {
    if (change.kind === "CREATE")
      return (
        change.code +
        " / " +
        change.name +
        ", " +
        t("상위 부서") +
        ": " +
        (change.parentId
          ? (names.get(change.parentId) ?? "")
          : t("최상위 부서"))
      );
    const dept = names.get(change.orgId) ?? change.orgId;
    if (change.kind === "RENAME")
      return dept + ", " + t("새 이름") + ": " + change.name;
    if (change.kind === "MOVE")
      return (
        dept +
        ", " +
        t("상위 부서") +
        ": " +
        (change.parentId
          ? (names.get(change.parentId) ?? "")
          : t("최상위 부서"))
      );
    if (change.kind === "ASSIGN")
      return (
        (labels.get(change.employeeId) ?? change.employeeId) +
        ", " +
        t("이동할 부서") +
        ": " +
        dept
      );
    return dept;
  }
  function save() {
    void write.run(async () => {
      const result = await write.send<{ id: string }>(api, {
        action: "save",
        id: plan?.id ?? null,
        rowVersion: plan?.rowVersion ?? null,
        title,
        effectiveOn,
        reasonId: reasonId || null,
        changes,
      });
      setDirty(false);
      saved(result.id, "조직개편안을 저장했습니다. 검토 결과를 확인하세요.");
    });
  }
  function act(action: "confirm" | "cancel") {
    if (!plan) return;
    void write.run(async () => {
      await write.send(api, {
        action,
        id: plan.id,
        rowVersion: plan.rowVersion,
      });
      saved(
        plan.id,
        action === "confirm"
          ? "조직개편안을 예약했습니다."
          : "조직개편안을 취소했습니다.",
      );
    });
  }
  const cancellable =
    plan &&
    (plan.status === "DRAFT" ||
      (plan.status === "CONFIRMED" && plan.effectiveOn > data.today));
  return (
    <GridPanel title={plan ? "조직개편안" : "새 조직개편안"}>
      <form
        className="orgMasterForm"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        {plan && (
          <p>
            {t(statusLabels[plan.status])}
            {plan.failure ? " / " + plan.failure : ""}
          </p>
        )}
        <TextField
          label="개편안 제목"
          required
          maxLength={120}
          value={title}
          readOnly={!editable}
          onChange={(event) => {
            setTitle(event.target.value);
            setDirty(true);
          }}
        />
        <TextField
          type="date"
          label="효력일"
          required
          min={nextDay(data.today)}
          value={effectiveOn}
          readOnly={!editable}
          hint={
            !plan || cancellable
              ? "효력일 전날까지 예약을 취소할 수 있습니다."
              : undefined
          }
          onChange={(event) => {
            setEffectiveOn(event.target.value);
            setDirty(true);
          }}
        />
        <label className="orgMasterField">
          {t("사원 이동 발령 사유")}
          <select
            value={reasonId}
            disabled={!editable}
            required={hasMoves}
            onChange={(event) => {
              setReasonId(event.target.value);
              setDirty(true);
            }}
          >
            <option value="">{t("선택 안 함")}</option>
            {data.reasons.map((reason) => (
              <option key={reason.id} value={reason.id}>
                {reason.name}
              </option>
            ))}
          </select>
        </label>
        {hasMoves && !data.reasons.length && (
          <p>{t("인사 기준관리에서 발령 사유를 먼저 등록하세요.")}</p>
        )}
        <strong>{formatMessage(t("변경 {0}건"), [changes.length])}</strong>
        {changes.length ? (
          <ol className="orgMasterChanges">
            {changes.map((change, index) => (
              <li key={keyOf(change)}>
                <span>
                  <strong>{t(kindLabels[change.kind])}</strong>{" "}
                  {describe(change)}
                </span>
                {editable && (
                  <ActionButton
                    onClick={() =>
                      edit(changes.filter((_, at) => at !== index))
                    }
                  >
                    {t("삭제")}
                  </ActionButton>
                )}
              </li>
            ))}
          </ol>
        ) : (
          <p>{t("아래에서 변경 내용을 추가하세요.")}</p>
        )}
        {write.error && (
          <p className="inboxError" role="alert">
            {t(write.error)}
          </p>
        )}
        <div className="orgMasterActions">
          {editable && (
            <ActionButton
              primary
              type="submit"
              pending={write.busy}
              pendingLabel={t("저장 중")}
              disabled={!dirty}
            >
              {t("임시저장")}
            </ActionButton>
          )}
          {plan?.status === "DRAFT" && (
            <ActionButton
              disabled={dirty || write.busy || plan.issues.length > 0}
              onClick={() => act("confirm")}
            >
              {t("예약 확정")}
            </ActionButton>
          )}
          {cancellable && (
            <ActionButton
              disabled={dirty || write.busy}
              onClick={() => act("cancel")}
            >
              {t("개편안 취소")}
            </ActionButton>
          )}
        </div>
      </form>
      {editable && (
        <ChangeForm
          effectiveOn={effectiveOn}
          departments={departments}
          targets={targets}
          add={(change, label) => {
            if (label && change.kind === "ASSIGN")
              setLabels((current) =>
                new Map(current).set(change.employeeId, label),
              );
            edit([...changes, change]);
          }}
        />
      )}
    </GridPanel>
  );
}

function keyOf(change: ReorganizationChange) {
  return change.kind === "ASSIGN"
    ? change.kind + change.employeeId
    : change.kind + change.orgId;
}

function ChangeForm({
  effectiveOn,
  departments,
  targets,
  add,
}: {
  effectiveOn: string;
  departments: { id: string; code: string; name: string }[];
  targets: { id: string; code: string; name: string }[];
  add: (change: ReorganizationChange, label?: string) => void;
}) {
  const { t } = useLanguage();
  const [kind, setKind] = useState<ReorganizationChangeKind>("CREATE");
  const [source, setSource] = useState("");
  const members = useRemote<OrgChart>(
    kind === "ASSIGN" && source && effectiveOn
      ? "/api/org-master/chart?" +
          new URLSearchParams({ asOf: effectiveOn, orgId: source })
      : null,
    usePurchaseExpiry(),
  );
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = Object.fromEntries(new FormData(form)) as Record<
      string,
      string
    >;
    const parentId = fields.parentId || null;
    if (kind === "CREATE")
      add({
        kind,
        orgId: clientUuid(),
        code: fields.code.trim().toUpperCase(),
        name: fields.name.trim(),
        parentId,
      });
    else if (kind === "RENAME")
      add({ kind, orgId: fields.orgId, name: fields.name.trim() });
    else if (kind === "MOVE") add({ kind, orgId: fields.orgId, parentId });
    else if (kind === "CLOSE") add({ kind, orgId: fields.orgId });
    else {
      const member = members.data?.members.find(
        (row) => row.id === fields.employeeId,
      );
      add(
        { kind, employeeId: fields.employeeId, orgId: fields.orgId },
        member ? member.employeeNo + " " + member.name : undefined,
      );
    }
    form.reset();
    setSource("");
  }
  const options = (rows: typeof departments) =>
    rows.map((row) => (
      <option key={row.id} value={row.id}>
        {row.code} / {row.name}
      </option>
    ));
  const department = (name: string, label: string, rows = departments) => (
    <label className="orgMasterField">
      {t(label)}
      <select name={name} required defaultValue="">
        <option value="">{t("부서 선택")}</option>
        {options(rows)}
      </select>
    </label>
  );
  const parent = (
    <label className="orgMasterField">
      {t("상위 부서")}
      <select name="parentId" defaultValue="">
        <option value="">{t("최상위 부서")}</option>
        {options(targets)}
      </select>
    </label>
  );
  return (
    <form
      key={kind}
      className="orgMasterForm"
      aria-label={t("변경 추가")}
      onSubmit={submit}
    >
      <label className="orgMasterField">
        {t("변경 구분")}
        <select
          value={kind}
          onChange={(event) => {
            setKind(event.target.value as ReorganizationChangeKind);
            setSource("");
          }}
        >
          {Object.entries(kindLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {t(label)}
            </option>
          ))}
        </select>
      </label>
      {kind === "CREATE" && (
        <>
          <TextField
            name="code"
            label="부서 코드"
            required
            maxLength={20}
            pattern="[A-Z0-9_\-]{1,20}"
            hint="영문 대문자, 숫자, 밑줄, 하이픈을 사용할 수 있습니다."
          />
          <TextField name="name" label="부서 이름" required maxLength={120} />
          {parent}
        </>
      )}
      {kind === "RENAME" && (
        <>
          {department("orgId", "대상 부서")}
          <TextField name="name" label="새 이름" required maxLength={120} />
        </>
      )}
      {kind === "MOVE" && (
        <>
          {department("orgId", "대상 부서")}
          {parent}
        </>
      )}
      {kind === "CLOSE" && department("orgId", "폐지할 부서")}
      {kind === "ASSIGN" && (
        <>
          <label className="orgMasterField">
            {t("현재 부서")}
            <select
              value={source}
              required
              onChange={(event) => setSource(event.target.value)}
            >
              <option value="">{t("부서 선택")}</option>
              {options(departments)}
            </select>
          </label>
          <label className="orgMasterField">
            {t("이동할 사원")}
            <select
              name="employeeId"
              required
              defaultValue=""
              disabled={!members.data}
            >
              <option value="">
                {members.data && !members.data.members.length
                  ? t("기준일 소속 사원이 없습니다.")
                  : t("사원 선택")}
              </option>
              {members.data?.members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.employeeNo} / {member.name}
                </option>
              ))}
            </select>
          </label>
          {department("orgId", "이동할 부서", targets)}
        </>
      )}
      <ActionButton type="submit">{t("변경 추가")}</ActionButton>
    </form>
  );
}

function Review({ plan }: { plan: ReorganizationDetail }) {
  const { t } = useLanguage();
  const diff = plan.diff;
  const loadRows = useCallback(
    async (start: number, end: number) => ({
      rows: diff.slice(start, end).map((row, index) => ({
        id: String(start + index),
        kind: t(kindLabels[row.kind]),
        target: row.target,
        before: t(row.before),
        after: t(row.after),
      })),
      total: diff.length,
    }),
    [diff, t],
  );
  const columns = [
    column("kind", "구분"),
    column("target", "대상"),
    column("before", "변경 전"),
    column("after", "변경 후"),
  ];
  return (
    <div className="orgMasterReview">
      {plan.status === "DRAFT" &&
        (plan.issues.length ? (
          <div className="inboxError" role="alert">
            <strong>{t("예약 전에 확인할 내용")}</strong>
            <ul>
              {plan.issues.map((issue) => (
                <li key={issue}>{t(issue)}</li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="inboxNotice" role="status">
            {t("검토 결과 예약할 수 있습니다.")}
          </p>
        ))}
      <GridPanel title="변경 전후 비교">
        {diff.length ? (
          <div className="workspaceGridArea">
            <DataGrid
              key={plan.id + plan.rowVersion}
              mode="browse"
              label={t("변경 전후 비교")}
              columns={columns}
              loadRows={loadRows}
              pageSize={10}
            />
          </div>
        ) : (
          <p className="orgMasterMessage">{t("변경 내용이 없습니다.")}</p>
        )}
      </GridPanel>
      <div className="orgMasterColumns">
        <GridPanel title="효력일 전 조직도">
          <OrgChartTree nodes={plan.before} label="효력일 전 조직도" />
        </GridPanel>
        <GridPanel title="효력일 후 조직도">
          <OrgChartTree nodes={plan.after} label="효력일 후 조직도" />
        </GridPanel>
      </div>
    </div>
  );
}
