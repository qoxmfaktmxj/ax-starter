"use client";

import { useState, type FormEvent } from "react";
import type {
  PerformanceCycle,
  PerformanceReview,
  PerformanceWorkspace,
} from "@/packages/contracts/performance";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton, TextField } from "@/packages/ui/workspace/Workspace";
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
import { useWorkspaceUser } from "../useWorkspaceUser";
import "./performance.css";

const endpoint = "/api/performance";
const status = {
  assigned: "평가자 배정",
  submitted: "제출 완료",
  finalized: "확정",
};
type Send = (data: object) => Promise<void>;

function ReviewResult({ review }: { review: PerformanceReview }) {
  if (!review.result) return null;
  const result = review.result;
  return (
    <>
      <dl className="performanceScores">
        {review.snapshot.criteria.map((criterion, index) => (
          <div key={criterion.name}>
            <dt>{criterion.name}</dt>
            <dd>{result.scores[index]} / 5</dd>
          </div>
        ))}
      </dl>
      <p className="performanceFeedback">{result.feedback}</p>
    </>
  );
}

function ReviewEditor({
  review,
  send,
  busy,
  today,
}: {
  review: PerformanceReview;
  send: Send;
  busy: boolean;
  today: string;
}) {
  const { t } = useLanguage();
  const [scores, setScores] = useState(() =>
    review.snapshot.criteria.map(() => ""),
  );
  const [feedback, setFeedback] = useState("");
  const { snapshot } = review;
  const editable =
    review.status === "assigned" &&
    snapshot.beginsOn <= today &&
    today <= snapshot.endsOn;
  usePurchaseDraft({
    dirty: editable && (scores.some(Boolean) || Boolean(feedback)),
    busy,
  });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void send({
      action: "submit",
      id: review.id,
      rowVersion: review.rowVersion,
      scores: scores.map(Number),
      feedback,
    });
  }
  return (
    <article className="performanceReview">
      <h3>
        {snapshot.employeeName} / {snapshot.employeeNo} / {snapshot.title} /{" "}
        {t(status[review.status])}
      </h3>
      <p>
        {snapshot.beginsOn} ~ {snapshot.endsOn}
      </p>
      {review.result && <ReviewResult review={review} />}
      {editable && (
        <form onSubmit={submit}>
          <fieldset disabled={busy}>
            {snapshot.criteria.map((criterion, index) => (
              <label key={criterion.name}>
                {criterion.name}
                <small>{criterion.description}</small>
                <select
                  required
                  value={scores[index]}
                  onChange={(e) => {
                    const score = e.target.value;
                    setScores((current) =>
                      current.map((old, i) => (i === index ? score : old)),
                    );
                  }}
                >
                  <option value="">{t("점수 선택")}</option>
                  {[1, 2, 3, 4, 5].map((score) => (
                    <option key={score} value={score}>
                      {score}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            <label>
              {t("평가 의견")}{" "}
              <textarea
                required
                maxLength={1000}
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
              />
            </label>
            <div className="inboxActions">
              <ActionButton primary type="submit">
                {t("평가 제출")}
              </ActionButton>
            </div>
          </fieldset>
        </form>
      )}
      {review.status === "assigned" && !editable && (
        <p>{t("평가 기간 중에 결과를 제출할 수 있습니다.")}</p>
      )}
    </article>
  );
}

function CycleEditor({
  cycle,
  orgs,
  send,
  busy,
}: {
  cycle?: PerformanceCycle;
  orgs: PerformanceWorkspace["organizations"];
  send: Send;
  busy: boolean;
}) {
  const { t } = useLanguage();
  const [orgId, setOrgId] = useState(cycle?.orgId ?? orgs[0]?.id ?? "");
  const [title, setTitle] = useState(cycle?.title ?? "");
  const [beginsOn, setBeginsOn] = useState(cycle?.beginsOn ?? "");
  const [endsOn, setEndsOn] = useState(cycle?.endsOn ?? "");
  const [criteria, setCriteria] = useState(() =>
    (cycle?.criteria ?? [{ name: "", description: "" }]).map(
      (criterion, key) => ({ ...criterion, key }),
    ),
  );
  const [key, setKey] = useState(criteria.length);
  const [dirty, setDirty] = useState(false);
  usePurchaseDraft({ dirty, busy });
  function update(index: number, field: "name" | "description", value: string) {
    setDirty(true);
    setCriteria((list) =>
      list.map((entry, i) =>
        i === index ? { ...entry, [field]: value } : entry,
      ),
    );
  }
  return (
    <form
      className="performanceForm"
      onChange={() => setDirty(true)}
      onSubmit={(e) => {
        e.preventDefault();
        void send({
          action: "saveCycle",
          id: cycle?.id ?? null,
          rowVersion: cycle?.rowVersion ?? null,
          orgId,
          title,
          beginsOn,
          endsOn,
          criteria: criteria.map(({ name, description }) => ({
            name,
            description,
          })),
        });
      }}
    >
      <fieldset disabled={busy}>
        {!cycle && (
          <label>
            {t("평가 조직")}
            <select
              value={orgId}
              required
              onChange={(e) => setOrgId(e.target.value)}
            >
              {orgs.map((org) => (
                <option value={org.id} key={org.id}>
                  {org.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <TextField
          label="평가 이름"
          required
          maxLength={100}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <div className="performanceColumns">
          <TextField
            label="평가 시작일"
            type="date"
            required
            value={beginsOn}
            onChange={(e) => setBeginsOn(e.target.value)}
          />
          <TextField
            label="평가 종료일"
            type="date"
            required
            min={beginsOn}
            value={endsOn}
            onChange={(e) => setEndsOn(e.target.value)}
          />
        </div>
        <h3>{t("평가 기준")}</h3>
        {criteria.map((criterion, index) => (
          <div className="performanceCriteria" key={criterion.key}>
            <TextField
              label={t("기준 이름") + " " + (index + 1)}
              required
              maxLength={100}
              value={criterion.name}
              onChange={(e) => update(index, "name", e.target.value)}
            />
            <TextField
              label={t("채점 안내") + " " + (index + 1)}
              required
              maxLength={300}
              value={criterion.description}
              onChange={(e) => update(index, "description", e.target.value)}
            />
            <ActionButton
              disabled={criteria.length === 1}
              aria-label={t("기준 삭제") + " " + (index + 1)}
              onClick={() => {
                setDirty(true);
                setCriteria((list) =>
                  list.filter((entry) => entry.key !== criterion.key),
                );
              }}
            >
              {t("삭제")}
            </ActionButton>
          </div>
        ))}
        <div className="inboxActions">
          <ActionButton
            disabled={criteria.length >= 10}
            onClick={() => {
              setDirty(true);
              setCriteria((list) => [
                ...list,
                { key, name: "", description: "" },
              ]);
              setKey(key + 1);
            }}
          >
            {t("기준 추가")}
          </ActionButton>
          <ActionButton primary type="submit">
            {t("평가 기간 저장")}
          </ActionButton>
        </div>
      </fieldset>
    </form>
  );
}

function Assignment({
  cycle,
  review,
  send,
  busy,
  cancel,
}: {
  cycle: PerformanceCycle;
  review?: PerformanceReview;
  send: Send;
  busy: boolean;
  cancel: () => void;
}) {
  const { t } = useLanguage();
  const original = review?.snapshot.employeeNo ?? "";
  const [employeeNo, setEmployeeNo] = useState(original);
  const [evaluatorNo, setEvaluatorNo] = useState(
    review?.snapshot.evaluatorNo ?? "",
  );
  usePurchaseDraft({
    busy,
    dirty:
      employeeNo !== original ||
      evaluatorNo !== (review?.snapshot.evaluatorNo ?? ""),
  });
  return (
    <form
      className="performanceForm"
      onSubmit={(e) => {
        e.preventDefault();
        void send({
          action: "assign",
          cycleId: cycle.id,
          employeeNo,
          evaluatorNo,
          rowVersion: review?.rowVersion ?? null,
        });
      }}
    >
      <fieldset disabled={busy}>
        <div className="performanceColumns">
          <TextField
            label="대상 사번"
            value={employeeNo}
            readOnly={Boolean(review)}
            maxLength={20}
            required
            onChange={(e) => setEmployeeNo(e.target.value)}
          />
          <TextField
            label="평가자 사번"
            value={evaluatorNo}
            maxLength={20}
            required
            onChange={(e) => setEvaluatorNo(e.target.value)}
          />
        </div>
        <div className="inboxActions">
          {review && (
            <ActionButton onClick={cancel}>{t("편집 취소")}</ActionButton>
          )}
          <ActionButton primary type="submit">
            {t(review ? "평가자 변경" : "평가자 배정")}
          </ActionButton>
        </div>
      </fieldset>
    </form>
  );
}

function Manage({
  view,
  selected,
  choose,
  send,
  busy,
}: {
  view: PerformanceWorkspace;
  selected: string;
  choose: (id: string) => void;
  send: Send;
  busy: boolean;
}) {
  const { t } = useLanguage();
  const go = usePurchaseNavigation();
  const [reassign, setReassign] = useState<PerformanceReview>();
  const cycle = view.cycles.find((c) => c.id === selected);
  return (
    <section className="inboxPanel" aria-label={t("평가 기간과 배정")}>
      <h2>{t("평가 기간과 배정")}</h2>
      <label>
        {t("평가 기간")}
        <select
          value={selected}
          onChange={(e) => {
            const value = e.target.value;
            go(() => choose(value));
          }}
        >
          <option value="">{t("새 평가 기간")}</option>
          {view.cycles.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title} /{" "}
              {view.organizations.find((o) => o.id === c.orgId)?.name}
            </option>
          ))}
        </select>
      </label>
      {cycle?.hasAssignments ? (
        <>
          <p>
            {cycle.beginsOn} ~ {cycle.endsOn}
          </p>
          <ul>
            {cycle.criteria.map((c) => (
              <li key={c.name}>
                {c.name} / {c.description}
              </li>
            ))}
          </ul>
        </>
      ) : (
        view.organizations.length > 0 && (
          <CycleEditor
            key={selected || "new"}
            cycle={cycle}
            orgs={view.organizations}
            send={send}
            busy={busy}
          />
        )
      )}
      {cycle && (
        <>
          <h3>{t("평가 대상과 평가자")}</h3>
          {view.today <= cycle.endsOn && (
            <Assignment
              key={reassign?.id ?? "new"}
              cycle={cycle}
              review={reassign}
              busy={busy}
              send={send}
              cancel={() => go(() => setReassign(undefined))}
            />
          )}
          {view.reviews.length === 0 && <p>{t("배정된 평가가 없습니다.")}</p>}
          {view.reviews.map((review) => (
            <details className="performanceReview" key={review.id}>
              <summary>
                {review.snapshot.employeeName} / {review.snapshot.employeeNo} /{" "}
                {t(status[review.status])}
              </summary>
              <p>
                {t("평가자")} {review.snapshot.evaluatorName} /{" "}
                {review.snapshot.evaluatorNo}
              </p>
              <ReviewResult review={review} />
              {review.status === "assigned" && view.today <= cycle.endsOn && (
                <ActionButton
                  disabled={busy}
                  onClick={() => go(() => setReassign(review))}
                >
                  {t("평가자 편집")}
                </ActionButton>
              )}
              {review.status === "submitted" && (
                <ActionButton
                  primary
                  pending={busy}
                  onClick={() =>
                    go(() =>
                      send({
                        action: "finalize",
                        id: review.id,
                        rowVersion: review.rowVersion,
                      }),
                    )
                  }
                >
                  {t("평가 확정")}
                </ActionButton>
              )}
            </details>
          ))}
        </>
      )}
    </section>
  );
}

function Workspace({ manager, self }: { manager: boolean; self: boolean }) {
  const { t } = useLanguage();
  const navigate = usePurchaseNavigation();
  const unauthorized = usePurchaseExpiry();
  const [selected, setSelected] = useState("");
  const [selectedAssignment, setSelectedAssignment] = useState("");
  const [tab, setTab] = useState<"manage" | "assigned" | "own">(
    manager ? "manage" : "assigned",
  );
  const view = useRemote<PerformanceWorkspace>(
    selected ? endpoint + "?cycle=" + selected : endpoint,
    unauthorized,
  );
  const mutation = useMutation();
  async function send(data: object) {
    await mutation.run(async () => {
      const saved = await mutation.send<{ id: string }>(endpoint, data);
      if (
        "action" in data &&
        data.action === "saveCycle" &&
        selected !== saved.id
      )
        setSelected(saved.id);
      else view.reload();
    });
  }
  if (!view.data) return <FetchState {...view} />;
  const workspace = view.data;
  const assignment =
    workspace.assignments.find((review) => review.id === selectedAssignment) ??
    workspace.assignments[0];
  const tabs = [
    ...(manager ? [{ id: "manage" as const, label: "평가 관리" }] : []),
    ...(self
      ? [
          { id: "assigned" as const, label: "내 평가 배정" },
          { id: "own" as const, label: "내 평가 결과" },
        ]
      : []),
  ];
  return (
    <>
      {mutation.error && (
        <p className="inboxError" role="alert">
          {t(mutation.error)}
        </p>
      )}
      <div
        className="inboxActions"
        role="group"
        aria-label={t("평가 업무 선택")}
      >
        {tabs.map(({ id, label }) => (
          <ActionButton
            key={id}
            primary={tab === id}
            aria-pressed={tab === id}
            onClick={() => {
              if (tab !== id) navigate(() => setTab(id));
            }}
          >
            {t(label)}
          </ActionButton>
        ))}
      </div>
      {manager && tab === "manage" && (
        <Manage
          key={selected}
          view={workspace}
          selected={selected}
          choose={setSelected}
          send={send}
          busy={mutation.busy}
        />
      )}
      {self && tab === "assigned" && (
        <section className="inboxPanel" aria-label={t("내 평가 배정")}>
          <h2>{t("내 평가 배정")}</h2>
          {!assignment && <p>{t("배정된 평가가 없습니다.")}</p>}
          {assignment && (
            <>
              <label>
                {t("평가 대상")}
                <select
                  value={assignment.id}
                  onChange={(event) => {
                    const id = event.target.value;
                    navigate(() => setSelectedAssignment(id));
                  }}
                >
                  {workspace.assignments.map((review) => (
                    <option key={review.id} value={review.id}>
                      {review.snapshot.employeeName} /{" "}
                      {review.snapshot.employeeNo} / {review.snapshot.title}
                    </option>
                  ))}
                </select>
              </label>
              <ReviewEditor
                key={assignment.id + assignment.rowVersion}
                review={assignment}
                send={send}
                today={workspace.today}
                busy={mutation.busy}
              />
            </>
          )}
        </section>
      )}
      {self && tab === "own" && (
        <section className="inboxPanel" aria-label={t("내 평가 결과")}>
          <h2>{t("내 평가 결과")}</h2>
          {workspace.ownResults.length === 0 && (
            <p>{t("확정된 평가 결과가 없습니다.")}</p>
          )}
          {workspace.ownResults.map((review) => (
            <details className="performanceReview" key={review.id}>
              <summary>
                {review.snapshot.title} / {review.snapshot.beginsOn} ~{" "}
                {review.snapshot.endsOn}
              </summary>
              <ReviewResult review={review} />
            </details>
          ))}
        </section>
      )}
    </>
  );
}

export default function Page() {
  const { me } = useWorkspaceUser();
  const manager = me?.permissions.includes("performance.manage") ?? false;
  const self = me?.permissions.includes("performance.self") ?? false;
  return (
    <PurchaseShell
      title="인사평가"
      currentHref="/performance"
      permission={manager ? "performance.manage" : "performance.self"}
    >
      <Workspace key={`${manager}/${self}`} manager={manager} self={self} />
    </PurchaseShell>
  );
}
