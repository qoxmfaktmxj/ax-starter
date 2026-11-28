"use client";
import {
  formatMessage,
  useLanguage,
} from "../../../../packages/ui/i18n/LanguageProvider";

import { useEffect, useRef, useState } from "react";
import {
  ActionButton,
  WorkspaceShell,
} from "@/packages/ui/workspace/Workspace";
import {
  statusNames,
  type ApprovalBox,
  type ApprovalPage,
  type ApprovalResult,
  type ApprovalDetail,
} from "@/packages/contracts/approvals";
import type {
  DraftLine,
  PurchaseApprovalDetail,
} from "@/packages/contracts/purchasing";
import type { EducationApprovalDetail } from "@/packages/contracts/education-requests";
import { scopeLabel, useWorkspaceUser } from "../useWorkspaceUser";
import { authClient } from "../../auth-client";
import { postJson, RequestFailure, useRemote } from "./client";
import { clientUuid } from "../clientUuid";
import "../my-requests/inbox.css";

const boxes: Record<ApprovalBox, string> = {
  mine: "상신한 건",
  pending: "처리할 건",
  processed: "내가 처리한 건",
};
const stepText = { ...statusNames, WAITING: "차례 전", SKIPPED: "종료" };
function stage(
  s: Pick<ApprovalDetail, "status" | "currentStep">,
  t: (key: string) => string,
) {
  return s.currentStep
    ? s.currentStep + " " + t("결재 대기")
    : t(statusNames[s.status]);
}

export default function ApprovalsPage() {
  const { t, dateFormat } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  const [box, setBox] = useState<ApprovalBox>("pending");
  const [page, setPage] = useState(1);
  const [id, setId] = useState("");
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const [reasonError, setReasonError] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const copyLines = useRef<{ source: string; lines: DraftLine[] } | null>(null);
  const flight = useRef(false),
    last = useRef({ payload: "", key: "" }),
    heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get("box") === "mine") setBox("mine");
    if (q.get("box") === "processed") setBox("processed");
    setId(q.get("id") ?? "");
    setReady(true);
  }, []);
  const canMine =
      me?.permissions.includes("education.draft") ||
      me?.permissions.includes("purchase.request"),
    canDecide = me?.permissions.includes("approval.decide");
  const authorized = box === "mine" ? canMine : canDecide;
  const list = useRemote<ApprovalPage>(
    ready && authorized ? "/api/approvals?box=" + box + "&page=" + page : null,
  );
  const detail = useRemote<EducationApprovalDetail | PurchaseApprovalDetail>(
    ready && authorized && id
      ? "/api/approvals/" + encodeURIComponent(id)
      : null,
  );
  useEffect(() => {
    if (detail.data) heading.current?.focus();
  }, [detail.data]);
  function select(next: string, nextBox = box) {
    setActionError("");
    setReasonError(false);
    setId(next);
    setReason("");
    setNotice("");
    last.current = { payload: "", key: "" };
    const url = new URL(window.location.href);
    url.searchParams.set("box", nextBox);
    if (next) url.searchParams.set("id", next);
    else url.searchParams.delete("id");
    window.history.replaceState(null, "", url);
  }
  function changeBox(value: ApprovalBox) {
    setBox(value);
    setPage(1);
    select("", value);
  }
  async function act(action: "APPROVED" | "REJECTED" | "withdraw" | "copy") {
    const doc = detail.data;
    if (!doc || flight.current) return;
    if (action === "REJECTED" && !reason.trim()) {
      setReasonError(true);
      document.getElementById("reject-reason")?.focus();
      return;
    }
    if (
      action === "copy" &&
      doc.kind === "purchase" &&
      copyLines.current?.source !== doc.id
    ) {
      copyLines.current = {
        source: doc.id,
        lines: doc.purchase.lines.map((l) => ({
          id: clientUuid(),
          itemId: l.id,
          quantity: l.quantity,
        })),
      };
    }
    const endpoint =
      action === "copy"
        ? doc.kind === "education"
          ? "/api/requests"
          : "/api/purchase-requests"
        : "/api/approvals/" +
          doc.id +
          "/" +
          (action === "withdraw" ? "withdraw" : "decision");
    const args =
      action === "copy"
        ? doc.kind === "education"
          ? { courseId: doc.education.courseId, reason: doc.education.reason }
          : {
              lines: copyLines.current!.lines,
            }
        : action === "withdraw"
          ? { rowVersion: doc.rowVersion }
          : {
              rowVersion: doc.rowVersion,
              decision: action,
              ...(action === "REJECTED" ? { reason: reason.trim() } : {}),
            };
    const payload = JSON.stringify([endpoint, args]);
    if (last.current.payload !== payload)
      last.current = { payload, key: clientUuid() };
    flight.current = true;
    setBusy(true);
    setActionError("");
    setReasonError(false);
    setNotice("");
    try {
      const res = await postJson<ApprovalResult | { id: string }>(endpoint, {
        requestId: last.current.key,
        ...args,
      });
      if (action === "copy") {
        window.location.assign(
          (doc.kind === "education" ? "/my-requests" : "/purchasing") +
            "?draft=" +
            res.id,
        );
        return;
      }
      last.current = { payload: "", key: "" };
      setReason("");
      setNotice(
        action === "withdraw"
          ? "신청을 회수했습니다."
          : action === "REJECTED"
            ? "반려했습니다."
            : "승인했습니다.",
      );
      list.reload();
      detail.reload();
    } catch (err) {
      setActionError(
        err instanceof RequestFailure
          ? err.message
          : "결과를 확인하지 못했습니다. 같은 작업을 다시 시도하세요.",
      );
      if (err instanceof RequestFailure && err.status < 500) {
        last.current = { payload: "", key: "" };
        detail.reload();
        list.reload();
      }
    } finally {
      flight.current = false;
      setBusy(false);
    }
  }
  if (!me || authError)
    return (
      <main className="workspaceAuth">
        <p role={authError ? "alert" : "status"}>
          {t(authError) || t("권한을 확인하고 있습니다.")}
        </p>
      </main>
    );
  const doc = detail.data;
  return (
    <WorkspaceShell
      scopeLabel={scopeLabel(me.dataScope)}
      onHome={() => window.location.assign("/")}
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
              {
                label: "인사/조직",
                icon: "user" as const,
                onSelect: () => window.location.assign("/organization"),
              },
            ]
          : []),
        ...(canMine
          ? [
              {
                label: "내 신청함",
                icon: "inbox" as const,
                onSelect: () => window.location.assign("/my-requests"),
              },
            ]
          : []),
        ...(canDecide
          ? [
              {
                label: "내 결재함",
                icon: "inbox" as const,
                active: box !== "mine",
                onSelect: () => changeBox("pending"),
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
          onSelect: () => window.location.assign("/design-system"),
        },
      ]}
    >
      <section className="workspaceMain inboxWorkspace">
        <header className="workspaceHeader">
          <h1>{box === "mine" ? t("상신한 건") : t("내 결재함")}</h1>
        </header>
        <nav
          className="inboxActions approvalTabs"
          aria-label={t("결재 목록 선택")}
        >
          {(Object.keys(boxes) as ApprovalBox[])
            .filter((b) => (b === "mine" ? canMine : canDecide))
            .map((b) => (
              <ActionButton
                key={b}
                disabled={busy}
                primary={box === b}
                aria-pressed={box === b}
                onClick={() => changeBox(b)}
              >
                {t(boxes[b])}
              </ActionButton>
            ))}
        </nav>
        {notice && (
          <p role="status" className="inboxNotice">
            {t(notice)}
          </p>
        )}
        {actionError && (
          <p role="alert" className="inboxError">
            {t(actionError)}
          </p>
        )}
        {!authorized ? (
          <p role="alert">{t("이 목록에 접근할 권한이 없습니다.")}</p>
        ) : (
          <div className="inboxColumns">
            <section className="inboxPanel" aria-label={t("결재 목록")}>
              <header>
                <h2 id="approval-list-title" tabIndex={-1}>
                  {t(boxes[box])}
                </h2>
              </header>
              {list.error ? (
                <p role="alert" className="inboxEmpty">
                  {t(list.error)}{" "}
                  <ActionButton onClick={list.reload}>
                    {t("다시 조회")}
                  </ActionButton>
                </p>
              ) : !list.data ? (
                <p role="status" className="inboxEmpty">
                  {t("목록을 불러오고 있습니다.")}
                </p>
              ) : (
                <>
                  {!list.data.rows.length ? (
                    <p className="inboxEmpty">
                      {t(boxes[box])}
                      {t("이 없습니다.")}
                    </p>
                  ) : (
                    <ul className="inboxRows approvalRows">
                      {list.data.rows.map((r) => (
                        <li key={r.id}>
                          <button
                            disabled={busy}
                            id={"approval-row-" + r.id}
                            aria-pressed={r.id === id}
                            onClick={() => select(r.id)}
                          >
                            <strong>{r.title}</strong>
                            <span className="approvalStage">{stage(r, t)}</span>
                            <span>
                              {r.receipt} /{" "}
                              {r.kind === "education"
                                ? t("교육 신청")
                                : r.kind === "purchase"
                                  ? t("구매요청")
                                  : r.kind}{" "}
                              / {r.applicant} / {r.organization}
                            </span>
                            <time dateTime={r.submittedAt}>
                              {dateFormat.format(new Date(r.submittedAt))}
                            </time>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {(page > 1 || list.data.hasNext) && (
                    <div className="inboxActions inboxEmpty">
                      <ActionButton
                        disabled={busy || page === 1}
                        onClick={() => {
                          select("");
                          setPage(page - 1);
                        }}
                      >
                        {t("이전")}
                      </ActionButton>
                      <span>{formatMessage(t("{0}쪽"), [page])}</span>
                      <ActionButton
                        disabled={busy || !list.data.hasNext}
                        onClick={() => {
                          select("");
                          setPage(page + 1);
                        }}
                      >
                        {t("다음")}
                      </ActionButton>
                    </div>
                  )}
                </>
              )}
            </section>
            {id && (
              <section
                id="request-detail"
                className="inboxPanel"
                aria-label={t("접수 상세")}
              >
                <header>
                  <h2 tabIndex={-1} ref={heading}>
                    {t("접수 상세")}
                  </h2>
                </header>
                <div className="inboxDetail">
                  {detail.error ? (
                    <p role="alert">
                      {t(detail.error)}{" "}
                      <ActionButton onClick={detail.reload}>
                        {t("상세 다시 조회")}
                      </ActionButton>
                    </p>
                  ) : !doc ? (
                    <p role="status">{t("상세를 불러오고 있습니다.")}</p>
                  ) : (
                    <>
                      <dl>
                        <dt>{t("접수번호")}</dt>
                        <dd>{doc.receipt}</dd>
                        <dt>{t("상태")}</dt>
                        <dd>{stage(doc, t)}</dd>
                        <dt>{t("신청자")}</dt>
                        <dd>
                          {doc.applicant} / {doc.organization}
                        </dd>
                        {doc.kind === "education" && (
                          <>
                            <dt>{t("교육 과정")}</dt>
                            <dd>
                              {doc.education.courseCode} /{" "}
                              {doc.education.courseName}
                            </dd>
                            <dt>{t("신청 사유")}</dt>
                            <dd>{doc.education.reason}</dd>
                          </>
                        )}
                      </dl>
                      {doc.kind === "purchase" && (
                        <>
                          <h3>{t("요청 품목")}</h3>
                          <ul>
                            {doc.purchase.lines.map((l) => (
                              <li key={l.sourceLineId}>
                                {l.code} / {l.name} / {l.quantity}
                                {l.unit}
                              </li>
                            ))}
                          </ul>
                          {doc.purchase.orders.length > 0 && (
                            <>
                              <h3>{t("연결된 발주 초안")}</h3>
                              {doc.purchase.orders.map((o) => (
                                <section key={o.id}>
                                  <strong>
                                    {o.number} / {o.supplier}
                                  </strong>
                                  <ul>
                                    {o.lines.map((l) => {
                                      const item = doc.purchase.lines.find(
                                        (i) =>
                                          i.sourceLineId === l.sourceLineId,
                                      )!;
                                      return (
                                        <li key={l.sourceLineId}>
                                          {item.name} / {l.quantity}
                                          {item.unit}
                                        </li>
                                      );
                                    })}
                                  </ul>
                                </section>
                              ))}
                            </>
                          )}
                        </>
                      )}
                      <h3>{t("결재 이력")}</h3>
                      <p>
                        {doc.policyVersion === null
                          ? t("기존 결재선")
                          : t("상신 당시 결재선 v") + doc.policyVersion}
                      </p>
                      <ol>
                        {doc.steps.map((s) => (
                          <li key={s.ordinal}>
                            {s.label} / {s.name} / {t(stepText[s.status])}{" "}
                            {s.actedAt && (
                              <time dateTime={s.actedAt}>
                                {dateFormat.format(new Date(s.actedAt))}
                              </time>
                            )}
                            {s.reason && (
                              <p>
                                <strong>{t("반려 사유")}</strong> {s.reason}
                              </p>
                            )}
                          </li>
                        ))}
                      </ol>
                      {doc.allowedActions.includes("decide") && (
                        <>
                          <label htmlFor="reject-reason">
                            {t("반려 사유 (반려 시 필수)")}
                          </label>
                          <textarea
                            id="reject-reason"
                            disabled={busy}
                            value={reason}
                            maxLength={500}
                            rows={3}
                            aria-invalid={reasonError || undefined}
                            aria-describedby={
                              reasonError ? "reject-reason-error" : undefined
                            }
                            onChange={(e) => {
                              setReason(e.target.value);
                              setReasonError(false);
                            }}
                          />
                          {reasonError && (
                            <p
                              id="reject-reason-error"
                              role="alert"
                              className="inboxError"
                            >
                              {t("반려 사유를 입력하세요.")}
                            </p>
                          )}
                          <div className="inboxActions">
                            <ActionButton
                              primary
                              disabled={busy}
                              onClick={() => void act("APPROVED")}
                            >
                              {t("승인")}
                            </ActionButton>
                            <ActionButton
                              disabled={busy}
                              onClick={() => void act("REJECTED")}
                            >
                              {t("반려")}
                            </ActionButton>
                          </div>
                        </>
                      )}
                      {doc.allowedActions.includes("withdraw") && (
                        <ActionButton
                          disabled={busy}
                          onClick={() => void act("withdraw")}
                        >
                          {t("신청 회수")}
                        </ActionButton>
                      )}
                      {doc.allowedActions.includes("copy") && (
                        <ActionButton
                          primary
                          disabled={busy}
                          onClick={() => void act("copy")}
                        >
                          {t("복사해 새로 작성")}
                        </ActionButton>
                      )}
                      {busy && <p role="status">{t("처리 중입니다.")}</p>}
                    </>
                  )}
                  <div className="inboxActions">
                    <ActionButton
                      className="approvalBack"
                      disabled={busy}
                      onClick={() => {
                        const target = id;
                        select("");
                        requestAnimationFrame(() =>
                          (
                            document.getElementById("approval-row-" + target) ??
                            document.getElementById("approval-list-title")
                          )?.focus(),
                        );
                      }}
                    >
                      {t("목록으로")}
                    </ActionButton>
                  </div>
                </div>
              </section>
            )}
          </div>
        )}
      </section>
    </WorkspaceShell>
  );
}
