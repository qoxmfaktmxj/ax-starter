"use client";
import { useLanguage } from "../../../../packages/ui/i18n/LanguageProvider";

import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import type {
  EducationDraft,
  EducationDraftSummary,
  EducationInbox,
  EducationRequestSave,
} from "../../../../packages/contracts/education-requests";
import { DirtyDialog } from "../../../../packages/ui/DirtyDialog";
import {
  ActionButton,
  SearchPanel,
  TextField,
  WorkspaceShell,
} from "../../../../packages/ui/workspace/Workspace";
import { availableShortcuts, groupwareMenu } from "../home/navigation";
import {
  isLeavingWorkspace,
  leaveWorkspace,
  signOutWorkspace,
} from "../leaveWorkspace";
import { clientUuid } from "../clientUuid";
import { scopeLabel, useWorkspaceUser } from "../useWorkspaceUser";
import { EducationDraftForm } from "./EducationDraftForm";
import "./inbox.css";

type Edit = {
  saved: EducationDraft | null;
  courseId: string | null;
  reason: string;
};
function courseTitle(draft: Pick<EducationDraftSummary, "course">) {
  return draft.course
    ? `${draft.course.code} / ${draft.course.name}`
    : "과정 미선택";
}

function matchesQuery(
  draft: Pick<EducationDraftSummary, "id" | "course">,
  term: string,
) {
  return `교육 신청 ${courseTitle(draft)} ${draft.id}`
    .toLocaleLowerCase()
    .includes(term.trim().toLocaleLowerCase());
}

async function read<T>(
  path: string,
  signal: AbortSignal,
  onUnauthorized: () => void,
): Promise<T> {
  const res = await fetch(path, { cache: "no-store", signal });
  if (!res.ok) {
    if (res.status === 401 && !signal.aborted) onUnauthorized();
    if (res.status === 409) {
      const problem = await res.json();
      if (problem.approvalId)
        window.location.assign(
          "/approvals?box=mine&id=" + encodeURIComponent(problem.approvalId),
        );
    }
    throw new Error(
      res.status === 403
        ? "신청함을 조회할 권한이 없습니다."
        : res.status === 404
          ? "신청서를 찾을 수 없습니다."
          : "정보를 불러오지 못했습니다.",
    );
  }
  return res.json();
}

export default function MyRequestsPage() {
  const { t, dateFormat } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  const [inbox, setInbox] = useState<EducationInbox | null>(null);
  const [listError, setListError] = useState("");
  const [revision, refresh] = useState(0);
  const [selectedId, setSelectedId] = useState("");
  const [resumeFromLink, setResumeFromLink] = useState(false);
  const [detail, setDetail] = useState<EducationDraft | null>(null);
  const [detailError, setDetailError] = useState("");
  const [detailRevision, refreshDetail] = useState(0);
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [edit, setEdit] = useState<Edit | null>(null);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [notice, setNotice] = useState("");
  const [intent, setIntent] = useState<string | null>(null);
  const command = useRef<EducationRequestSave | null>(null);
  const inFlight = useRef(false);
  const [expiredInput, setExpiredInput] = useState<string | null>(null);
  const expired = expiredInput !== null;
  const lastReason = useRef<string | null>(null);
  const lastInput = useRef<HTMLElement | null>(null);
  const loginNotice = useRef<HTMLParagraphElement>(null);
  const nextAfterSave = useRef<string | null>(null);
  const ended = useRef(false);
  const signingOut = useRef(false);
  const editing = useRef(false);
  editing.current = !!edit;
  const onUnauthorized = useCallback(() => {
    if (!editing.current && !ended.current) {
      leaveWorkspace("/login");
      return;
    }
    ended.current = true;
    setExpiredInput(lastReason.current ?? "");
    nextAfterSave.current = null;
    command.current = null;
    setIntent(null);
    setEdit(null);
    setInbox(null);
    setDetail(null);
    setSelectedId("");
  }, []);
  useEffect(() => {
    if (expired) loginNotice.current?.focus();
  }, [expired]);
  const focusDetail = useRef(false);
  const permitted =
    !expired && Boolean(me?.permissions.includes("education.draft"));
  useEffect(() => {
    if (
      me &&
      !me.permissions.includes("education.draft") &&
      me.permissions.includes("purchase.request")
    )
      window.location.replace("/purchasing");
  }, [me]);
  const dirty =
    !!edit &&
    (edit.courseId !== (edit.saved?.course?.id ?? null) ||
      edit.reason !== (edit.saved?.reason ?? "") ||
      uncertain);
  const formVisible = !!edit && !!inbox;

  useEffect(() => {
    if (!permitted) return;
    const params = new URLSearchParams(window.location.search);
    const id = params.get("draft");
    if (id !== null) {
      setResumeFromLink(true);
      if (z.uuid().safeParse(id).success) setSelectedId(id);
      else setDetailError("신청서를 찾을 수 없습니다.");
    } else if (params.get("new") === "1") {
      openForm(null, params.get("course"));
    }
  }, [permitted]);

  useEffect(() => {
    if (!permitted) return;
    const c = new AbortController();
    read<EducationInbox>("/api/requests", c.signal, onUnauthorized)
      .then((result) => {
        if (!c.signal.aborted) setInbox(result);
      })
      .catch((error: Error) => {
        if (!c.signal.aborted) setListError(error.message);
      });
    return () => c.abort();
  }, [permitted, revision, onUnauthorized]);

  useEffect(() => {
    if (!selectedId || !permitted || detail?.id === selectedId) return;
    const c = new AbortController();
    read<EducationDraft>(
      `/api/requests/${selectedId}`,
      c.signal,
      onUnauthorized,
    )
      .then((result) => {
        if (c.signal.aborted) return;
        setDetail(result);
        if (resumeFromLink) openForm(result);
      })
      .catch((error: Error) => {
        if (!c.signal.aborted) setDetailError(error.message);
      });
    return () => c.abort();
  }, [
    permitted,
    selectedId,
    detailRevision,
    detail?.id,
    resumeFromLink,
    onUnauthorized,
  ]);

  useEffect(() => {
    if (!edit && inbox && (detail || detailError) && focusDetail.current) {
      document.getElementById("request-detail-title")?.focus();
      focusDetail.current = false;
    }
  }, [detail, detailError, inbox, edit]);

  useEffect(() => {
    if (formVisible)
      document.querySelector<HTMLElement>(".requestExample h2")?.focus();
  }, [formVisible]);

  useEffect(() => {
    if (!dirty && !expired) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (isLeavingWorkspace()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, expired]);

  function loadList() {
    setInbox(null);
    setListError("");
    refresh((v) => v + 1);
  }
  function loadDetail(id: string, moveFocus = true) {
    focusDetail.current = moveFocus;
    setDetail(null);
    setDetailError("");
    setSelectedId(id);
    refreshDetail((v) => v + 1);
  }
  function openForm(
    saved: EducationDraft | null,
    offering: string | null = null,
  ) {
    lastReason.current = null;
    nextAfterSave.current = null;
    command.current = null;
    setSaveError("");
    setConflict(false);
    setUncertain(false);
    setNotice("");
    setEdit({
      saved,
      courseId:
        saved?.course?.id ??
        (offering && /^TR[0-9a-f]{18}$/.test(offering) ? offering : null),
      reason: saved?.reason ?? "",
    });
  }
  function clearFormLink() {
    setResumeFromLink(false);
    const url = new URL(window.location.href);
    if (url.searchParams.has("draft") || url.searchParams.has("new")) {
      url.searchParams.delete("draft");
      url.searchParams.delete("new");
      url.searchParams.delete("course");
      window.history.replaceState(window.history.state, "", url);
    }
  }

  function go(destination: string) {
    setIntent(null);
    if (destination === "list" || destination === "latest") clearFormLink();
    if (destination === "latest") {
      setEdit(null);
      setNotice("");
      loadList();
      loadDetail(selectedId);
      return;
    }
    if (destination === "list") {
      if (resumeFromLink && !edit) loadDetail("", false);
      setEdit(null);
      if (uncertain || conflict) {
        if (uncertain && !edit?.saved) {
          setInput("");
          setQuery("");
        }
        loadList();
        loadDetail(edit?.saved?.id ?? "");
        return;
      }
      requestAnimationFrame(() =>
        (
          document.getElementById(`draft-${selectedId}`) ??
          document.getElementById("request-list-title")
        )?.focus(),
      );
      return;
    }
    if (destination === "logout") {
      signingOut.current = true;
      setBusy(true);
      void signOutWorkspace(dirty ? onUnauthorized : undefined)
        .catch(() => setSaveError("로그아웃하지 못했습니다. 다시 시도하세요."))
        .finally(() => {
          signingOut.current = false;
          setBusy(false);
        });
    } else leaveWorkspace(destination);
  }
  function navigate(destination: string) {
    if (inFlight.current || signingOut.current || intent || ended.current)
      return;
    nextAfterSave.current = null;
    if (dirty) setIntent(destination);
    else go(destination);
  }
  async function save(after?: string, keepEditing = false) {
    if (
      !edit ||
      inFlight.current ||
      signingOut.current ||
      conflict ||
      ended.current
    )
      return;
    if (after) nextAfterSave.current = after;
    if (keepEditing) nextAfterSave.current = null;
    setIntent(null);
    inFlight.current = true;
    setBusy(true);
    setSaveError("");
    if (!command.current) {
      command.current = {
        requestId: clientUuid(),
        courseId: edit.courseId,
        reason: edit.reason,
        ...(edit.saved
          ? { id: edit.saved.id, rowVersion: edit.saved.rowVersion }
          : {}),
      };
    }
    try {
      const res = await fetch("/api/requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(command.current),
      });
      if (ended.current) return;
      if (res.status === 401) {
        onUnauthorized();
        return;
      }
      if (!res.ok) {
        const problem = await res.json().catch(() => ({}));
        if (res.status >= 500) throw new Error();
        command.current = null;
        setUncertain(false);
        setConflict(
          Boolean(problem.approvalId) ||
            res.status === 404 ||
            problem.code === "VERSION_CONFLICT",
        );
        setSaveError(problem.message ?? "초안을 저장하지 못했습니다.");
        return;
      }
      const result = (await res.json()) as { id: string; rowVersion: number };
      command.current = null;
      setUncertain(false);
      if (keepEditing) {
        const saved: EducationDraft = {
          ...result,
          status: "DRAFT",
          updatedAt: new Date().toISOString(),
          reason: edit.reason,
          course: inbox?.courses.find((c) => c.id === edit.courseId) ?? null,
        };
        setEdit({ ...edit, saved });
        setSelectedId(result.id);
        setDetail(saved);
        refresh((v) => v + 1);
        return saved;
      }
      clearFormLink();
      setEdit(null);
      setNotice("교육 신청 초안을 임시저장했습니다.");
      const savedCourse =
        inbox?.courses.find((item) => item.id === edit.courseId) ?? null;
      if (
        query &&
        !matchesQuery({ id: result.id, course: savedCourse }, query)
      ) {
        setInput("");
        setQuery("");
      }
      loadList();
      loadDetail(result.id);
      const next = nextAfterSave.current;
      nextAfterSave.current = null;
      if (next && next !== "list") go(next);
    } catch {
      setUncertain(true);
      setSaveError(
        "저장 결과를 확인하지 못했습니다. 임시저장을 다시 누르면 같은 요청을 확인합니다.",
      );
    } finally {
      inFlight.current = false;
      if (!signingOut.current) setBusy(false);
    }
  }
  if (expired) {
    return (
      <main className="workspaceMain workReading">
        <p role="alert" tabIndex={-1} ref={loginNotice}>
          {t(
            "로그인 시간이 만료되었습니다. 입력한 사유를 복사한 뒤 다시 로그인하세요.",
          )}
        </p>
        <label>
          {t("신청 사유")}
          <textarea readOnly value={expiredInput} />
        </label>
        <ActionButton
          onClick={() => {
            lastReason.current = null;
            setExpiredInput("");
            leaveWorkspace("/login");
          }}
        >
          {t("입력 버리고 로그인")}
        </ActionButton>
      </main>
    );
  }
  if (me && !permitted && me.permissions.includes("purchase.request"))
    return (
      <main className="workspaceAuth">
        <p role="status">{t("권한을 확인하고 있습니다.")}</p>
      </main>
    );
  if (!me || authError || !permitted) {
    const message =
      authError || (me ? "내 신청함을 사용할 권한이 없습니다." : "");
    return (
      <main className="workspaceAuth">
        <p role={message ? "alert" : "status"}>
          {message || t("업무 권한을 확인하고 있습니다.")}
        </p>
        {message && <a href="/login">{t("로그인으로 이동")}</a>}
      </main>
    );
  }
  const rows = inbox?.drafts.filter((row) => matchesQuery(row, query)) ?? [];
  const current = detail?.id === selectedId ? detail : null;
  const applicant = inbox?.applicant.employee;
  const applicantName = applicant
    ? `${applicant.name} (${applicant.employeeNo})`
    : (inbox?.applicant.account ?? "");
  return (
    <WorkspaceShell
      scopeLabel={scopeLabel(me.dataScope)}
      onHome={() => navigate("/")}
      onSignOut={() => navigate("logout")}
      menu={groupwareMenu(
        availableShortcuts(me.permissions, me),
        "/my-requests",
      )}
      onNavigate={(href) => navigate(href === "/my-requests" ? "list" : href)}
    >
      <section
        className="workspaceMain inboxWorkspace"
        onFocusCapture={(event) => {
          const el = event.target;
          if (
            el instanceof HTMLElement &&
            el.closest(".requestExample") &&
            el.matches("textarea,button[aria-haspopup='dialog']")
          )
            lastInput.current = el;
        }}
      >
        <header className="workspaceHeader">
          <h1>{t("내 신청함")}</h1>
          {!edit && me.permissions.includes("purchase.request") && (
            <a href="/purchasing">{t("새 구매요청")}</a>
          )}
          {!edit && (
            <ActionButton onClick={() => navigate("/approvals?box=mine")}>
              {t("상신한 건")}
            </ActionButton>
          )}
          {!edit && !resumeFromLink && !!inbox?.drafts.length && (
            <ActionButton primary onClick={() => openForm(null)}>
              {t("새 신청")}
            </ActionButton>
          )}
        </header>
        {saveError && !edit && (
          <p role="alert" className="inboxError">
            {t(saveError)}
          </p>
        )}
        {notice && (
          <p className="inboxNotice" role="status">
            {t(notice)}
          </p>
        )}
        {listError ? (
          <div className="inboxPanel inboxEmpty">
            <p role="alert">{t(listError)}</p>
            <ActionButton onClick={loadList}>{t("다시 조회")}</ActionButton>
          </div>
        ) : !inbox ? (
          <p role="status">{t("신청 목록을 불러오고 있습니다.")}</p>
        ) : resumeFromLink && !edit ? (
          <div className="inboxPanel inboxEmpty">
            {detailError ? (
              <>
                <p role="alert">{t(detailError)}</p>
                {selectedId && (
                  <ActionButton onClick={() => loadDetail(selectedId, false)}>
                    {t("다시 조회")}
                  </ActionButton>
                )}
                <ActionButton onClick={() => navigate("list")}>
                  {t("목록으로")}
                </ActionButton>
              </>
            ) : (
              <p role="status">{t("신청 내용을 불러오고 있습니다.")}</p>
            )}
          </div>
        ) : edit ? (
          <>
            <EducationDraftForm
              courses={inbox.courses}
              applicant={applicantName}
              courseId={edit.courseId}
              reason={edit.reason}
              onChange={(courseId, reason) => {
                if (!inFlight.current && !uncertain) {
                  command.current = null;
                  if (edit.reason !== reason) lastReason.current = reason;
                  setEdit({ ...edit, courseId, reason });
                  if (!conflict) setSaveError("");
                }
              }}
              onUnauthorized={onUnauthorized}
              onSubmitPending={(pending) => {
                inFlight.current = pending;
                setBusy(pending);
              }}
              prepareReview={async () => {
                if (!dirty && edit.saved) return edit.saved;
                return await save(undefined, true);
              }}
              onSave={() => void save()}
              saving={busy}
              locked={uncertain}
              saveDisabled={conflict || (!dirty && !!edit.saved)}
              onCancel={() => navigate("list")}
            />
            {saveError && (
              <p role="alert" className="inboxError">
                {t(saveError)}
              </p>
            )}
            {conflict && (
              <ActionButton onClick={() => navigate("latest")}>
                {t("최신 내용 다시 조회")}
              </ActionButton>
            )}
          </>
        ) : (
          <>
            {inbox.drafts.length > 0 && (
              <SearchPanel
                aria-label={t("내 신청 검색")}
                onSubmit={(e) => {
                  e.preventDefault();
                  setQuery(input);
                  loadDetail("", false);
                  setNotice("");
                }}
              >
                <TextField
                  id="request-search"
                  label={t("신청 검색")}
                  placeholder={t("과정명, 과정 코드 또는 초안 ID")}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                />
              </SearchPanel>
            )}
            <div className="inboxColumns workspaceResultArea">
              <section
                className="inboxPanel"
                aria-labelledby="request-list-title"
              >
                <header>
                  <h2 id="request-list-title" tabIndex={-1}>
                    {t("신청 목록")}
                  </h2>
                  <span>
                    {rows.length}
                    {t("건")}
                  </span>
                </header>
                {!inbox.drafts.length ? (
                  <div className="inboxEmpty">
                    <p>{t("작성한 교육 신청이 없습니다.")}</p>
                    <ActionButton primary onClick={() => openForm(null)}>
                      {t("새 신청")}
                    </ActionButton>
                  </div>
                ) : !rows.length ? (
                  <div className="inboxEmpty">
                    <p>{t("검색 결과가 없습니다.")}</p>
                    <ActionButton
                      onClick={() => {
                        setInput("");
                        setQuery("");
                        document.getElementById("request-search")?.focus();
                      }}
                    >
                      {t("조건 초기화")}
                    </ActionButton>
                  </div>
                ) : (
                  <ul className="inboxRows">
                    {rows.map((row) => (
                      <li key={row.id}>
                        <button
                          type="button"
                          id={`draft-${row.id}`}
                          aria-pressed={selectedId === row.id}
                          aria-controls="request-detail"
                          onClick={() => {
                            setNotice("");
                            loadDetail(row.id);
                          }}
                        >
                          <strong>{courseTitle(row)}</strong>
                          <span>{t("작성 중")}</span>
                          <time dateTime={row.updatedAt}>
                            {dateFormat.format(new Date(row.updatedAt))}
                          </time>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              {inbox.drafts.length > 0 && rows.length > 0 && (
                <section
                  className="inboxPanel"
                  id="request-detail"
                  aria-labelledby="request-detail-title"
                >
                  <header>
                    <h2 id="request-detail-title" tabIndex={-1}>
                      {t("신청 상세")}
                    </h2>
                  </header>
                  {!selectedId ? (
                    <p className="inboxEmpty">
                      {t("목록에서 확인할 신청을 선택하세요.")}
                    </p>
                  ) : detailError ? (
                    <div className="inboxEmpty">
                      <p role="alert">{t(detailError)}</p>
                      <ActionButton onClick={() => loadDetail(selectedId)}>
                        {t("다시 조회")}
                      </ActionButton>
                    </div>
                  ) : !current ? (
                    <p role="status" className="inboxEmpty">
                      {t("신청 내용을 불러오고 있습니다.")}
                    </p>
                  ) : (
                    <div className="inboxDetail">
                      <dl>
                        <dt>{t("교육 과정")}</dt>
                        <dd>{courseTitle(current)}</dd>
                        <dt>{t("신청 사유")}</dt>
                        <dd>{current.reason || t("미입력")}</dd>
                        <dt>{t("수정 시각")}</dt>
                        <dd>
                          <time dateTime={current.updatedAt}>
                            {dateFormat.format(new Date(current.updatedAt))}
                          </time>
                        </dd>
                        <dt>{t("초안 ID")}</dt>
                        <dd className="inboxId">{current.id}</dd>
                      </dl>
                      <div className="inboxActions">
                        <ActionButton primary onClick={() => openForm(current)}>
                          {t("이어서 작성")}
                        </ActionButton>
                        <ActionButton
                          className="inboxBack"
                          onClick={() =>
                            document
                              .getElementById(`draft-${selectedId}`)
                              ?.focus()
                          }
                        >
                          {t("목록으로")}
                        </ActionButton>
                      </div>
                    </div>
                  )}
                </section>
              )}
            </div>
          </>
        )}
      </section>
      <DirtyDialog
        open={intent !== null}
        count={1}
        onContinue={() => setIntent(null)}
        returnFocusRef={lastInput}
        onDiscard={() => intent && go(intent)}
        canSave={!conflict && intent !== "latest"}
        onSave={() => {
          if (intent) void save(intent);
        }}
      />
    </WorkspaceShell>
  );
}
