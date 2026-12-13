"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  RecruitmentCommand,
  RecruitmentOverview,
  RecruitmentStage,
} from "@/packages/contracts/recruiting";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { businessTimeZone } from "@/packages/core/time-zone";
import {
  ActionButton,
  GridPanel,
  TextField,
  WorkspaceShell,
} from "@/packages/ui/workspace/Workspace";
import { clientUuid } from "../clientUuid";
import { availableShortcuts, groupwareMenu } from "../home/navigation";
import { leaveWorkspace } from "../leaveWorkspace";
import { useDiscardGuard } from "../useDiscardGuard";
import { scopeLabel, useWorkspaceUser } from "../useWorkspaceUser";
import "./recruiting.css";

type WithoutRequest<T> = T extends RecruitmentCommand
  ? Omit<T, "requestId">
  : never;
type Command = WithoutRequest<RecruitmentCommand>;
const stageLabel: Record<RecruitmentStage, string> = {
  APPLIED: "접수",
  INTERVIEW: "면접",
  PASSED: "합격",
  REJECTED: "불합격",
  HIRED: "입사 등록",
};
const seoulClock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: businessTimeZone,
  dateStyle: "short",
  timeStyle: "short",
});

async function overview(
  postingId = "",
  page = 1,
  signal?: AbortSignal,
): Promise<RecruitmentOverview> {
  const params = new URLSearchParams({ page: String(page) });
  if (postingId) params.set("postingId", postingId);
  const response = await fetch("/api/recruiting?" + params, {
    cache: "no-store",
    signal,
  });
  if (!response.ok)
    throw new Error(
      (await response.json()).message ?? "채용 정보를 조회하지 못했습니다.",
    );
  return response.json();
}

export default function RecruitingPage() {
  const { t } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  const allowed =
    me?.permissions.includes("recruiting.manage") && me.dataScope === "ALL";
  const [data, setData] = useState<RecruitmentOverview>();
  const [postingId, setPostingId] = useState("");
  const [page, setPage] = useState(1);
  const [candidateId, setCandidateId] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [dirty, setDirty] = useState(false);
  const [formRevision, setFormRevision] = useState(0);
  const request = useRef<{ payload: string; id: string } | null>(null);
  const returnFocus = useRef<HTMLDivElement>(null);
  const guard = useDiscardGuard(
    dirty,
    saving || loading,
    returnFocus,
    () => void leaveWorkspace("/login"),
  );
  const posting = data?.postings.find((item) => item.id === postingId);
  const candidate = data?.candidates.find((item) => item.id === candidateId);
  const busy = loading || saving || guard.leaving;

  useEffect(() => {
    if (!allowed) return;
    const controller = new AbortController();
    overview("", 1, controller.signal)
      .then(setData)
      .catch((failure) => {
        if (!controller.signal.aborted) setError(failure.message);
      });
    return () => controller.abort();
  }, [allowed]);

  async function load(nextId: string, nextPage = 1) {
    setLoading(true);
    setError("");
    try {
      const result = await overview(nextId, nextPage);
      setData(result);
      setPostingId(nextId);
      setPage(nextPage);
      return true;
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "채용 정보를 조회하지 못했습니다.",
      );
      return false;
    } finally {
      setLoading(false);
    }
  }

  function resetForms() {
    setDirty(false);
    setFormRevision((revision) => revision + 1);
  }

  function selectPosting(id: string, nextPage = 1) {
    guard.request(async () => {
      setNotice("");
      if (await load(id, nextPage)) {
        setCandidateId("");
        resetForms();
      }
    });
  }

  async function change(command: Command, form?: HTMLFormElement) {
    if (busy) return;
    setSaving(true);
    setError("");
    setNotice("");
    const payload = JSON.stringify(command);
    if (request.current?.payload !== payload)
      request.current = { payload, id: clientUuid() };
    try {
      const result = await fetch("/api/recruiting", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...command, requestId: request.current.id }),
      });
      if (!result.ok)
        throw new Error(
          (await result.json()).message ?? "채용 정보를 저장하지 못했습니다.",
        );
      const saved = (await result.json()) as { id: string };
      request.current = null;
      form?.reset();
      setDirty(false);
      setNotice(
        command.action === "hire"
          ? "합격자를 사원 원장에 등록했습니다."
          : "채용 정보를 저장했습니다.",
      );
      const nextId = command.action === "createPosting" ? saved.id : postingId;
      const nextPage =
        command.action === "createPosting" ||
        command.action === "createCandidate"
          ? 1
          : page;
      if (await load(nextId, nextPage)) {
        if (command.action === "createCandidate") setCandidateId(saved.id);
        if (command.action === "createPosting") setCandidateId("");
      }
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "채용 정보를 저장하지 못했습니다.",
      );
    } finally {
      setSaving(false);
    }
  }

  function submit(
    event: FormEvent<HTMLFormElement>,
    action: "createPosting" | "createCandidate" | "scheduleInterview" | "hire",
  ) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const field = (key: string) => String(values.get(key) ?? "");
    const command: Command =
      action === "createPosting"
        ? {
            action,
            orgId: field("orgId"),
            code: field("code"),
            title: field("title"),
            position: field("position"),
          }
        : action === "createCandidate"
          ? { action, postingId, name: field("name"), email: field("email") }
          : action === "scheduleInterview"
            ? {
                action,
                candidateId,
                rowVersion: candidate!.rowVersion,
                interviewAt: field("interviewAt"),
              }
            : {
                action,
                candidateId,
                rowVersion: candidate!.rowVersion,
                hireDate: field("hireDate"),
                employeeNo: field("employeeNo"),
              };
    void change(command, event.currentTarget);
  }

  function decide(command: Command) {
    guard.request(async () => {
      resetForms();
      await change(command);
    });
  }

  if (!me)
    return (
      <p role={authError ? "alert" : "status"}>
        {t(authError || "업무 계정을 확인하고 있습니다.")}
      </p>
    );
  return (
    <WorkspaceShell
      scopeLabel={scopeLabel(me.dataScope)}
      onHome={() => guard.navigate("/")}
      onSignOut={guard.signOut}
      onNavigate={(href) => {
        if (href !== "/recruiting") guard.navigate(href);
      }}
      menu={groupwareMenu(
        availableShortcuts(me.permissions, me),
        "/recruiting",
      )}
    >
      <section className="workspaceMain recruitingWorkspace">
        <header className="workspaceHeader">
          <h1>{t("채용/입사")}</h1>
        </header>
        {!allowed && (
          <p role="alert">{t("채용과 입사를 관리할 권한이 없습니다.")}</p>
        )}
        {(error || guard.error) && (
          <p role="alert">{t(error || guard.error)}</p>
        )}
        {notice && <p role="status">{t(notice)}</p>}
        {allowed && !data && !error && <p role="status">{t("조회 중")}</p>}
        {error && (
          <ActionButton
            disabled={busy}
            onClick={() => selectPosting(postingId, page)}
          >
            {t("다시 조회")}
          </ActionButton>
        )}
        {data && (
          <div
            className="recruitingPanels"
            key={formRevision}
            ref={returnFocus}
            tabIndex={-1}
          >
            <GridPanel title="채용공고 등록">
              <form
                className="workspaceFilters"
                onChange={() => setDirty(true)}
                onSubmit={(event) => submit(event, "createPosting")}
              >
                <TextField
                  label="코드"
                  name="code"
                  required
                  maxLength={20}
                  disabled={busy}
                  pattern={"[A-Za-z0-9_\\-]+"}
                />
                <TextField
                  label="공고명"
                  name="title"
                  required
                  maxLength={100}
                  disabled={busy}
                />
                <label>
                  {t("채용 조직")}
                  <select name="orgId" required defaultValue="" disabled={busy}>
                    <option value="">{t("선택하세요")}</option>
                    {data.organizations.map((org) => (
                      <option key={org.id} value={org.id}>
                        {org.name} ({org.code})
                      </option>
                    ))}
                  </select>
                </label>
                <TextField
                  label="직책"
                  name="position"
                  required
                  maxLength={50}
                  disabled={busy}
                />
                <ActionButton
                  type="submit"
                  primary
                  disabled={busy || !data.organizations.length}
                >
                  {t("공고 등록")}
                </ActionButton>
              </form>
            </GridPanel>
            <GridPanel title="채용공고">
              {!data.postings.length ? (
                <p className="workEmpty">{t("등록된 채용공고가 없습니다.")}</p>
              ) : (
                <div className="workspaceFilters">
                  <label>
                    {t("채용공고")}
                    <select
                      value={postingId}
                      disabled={busy}
                      onChange={(event) => selectPosting(event.target.value)}
                    >
                      <option value="">{t("선택하세요")}</option>
                      {data.postings.map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title} ({item.code})
                        </option>
                      ))}
                    </select>
                  </label>
                  {posting && (
                    <p>
                      {posting.orgName} / {posting.position} /{" "}
                      {t(posting.isOpen ? "접수 중" : "접수 종료")}
                    </p>
                  )}
                  {posting?.isOpen && (
                    <ActionButton
                      disabled={busy}
                      onClick={() =>
                        decide({
                          action: "closePosting",
                          postingId: posting.id,
                          rowVersion: posting.rowVersion,
                        })
                      }
                    >
                      {t("접수 마감")}
                    </ActionButton>
                  )}
                </div>
              )}
            </GridPanel>
            {posting?.isOpen && (
              <GridPanel title="지원자 등록">
                <form
                  className="workspaceFilters"
                  onChange={() => setDirty(true)}
                  onSubmit={(event) => submit(event, "createCandidate")}
                >
                  <TextField
                    label="성명"
                    name="name"
                    required
                    maxLength={80}
                    disabled={busy}
                  />
                  <TextField
                    label="이메일"
                    name="email"
                    type="email"
                    required
                    maxLength={254}
                    disabled={busy}
                  />
                  <ActionButton type="submit" primary disabled={busy}>
                    {t("지원자 등록")}
                  </ActionButton>
                </form>
              </GridPanel>
            )}
            {posting && (
              <GridPanel title="지원자">
                {!data.candidates.length ? (
                  <p className="workEmpty">{t("등록된 지원자가 없습니다.")}</p>
                ) : (
                  <>
                    <div className="workspaceFilters">
                      <label>
                        {t("지원자")}
                        <select
                          value={candidateId}
                          disabled={busy}
                          onChange={(event) => {
                            const id = event.target.value;
                            guard.request(() => {
                              resetForms();
                              setCandidateId(id);
                            });
                          }}
                        >
                          <option value="">{t("선택하세요")}</option>
                          {data.candidates.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.name} ({item.email}) /{" "}
                              {t(stageLabel[item.stage])}
                            </option>
                          ))}
                        </select>
                      </label>
                      <ActionButton
                        disabled={busy || page === 1}
                        onClick={() => selectPosting(postingId, page - 1)}
                      >
                        {t("이전")}
                      </ActionButton>
                      <span>{page}</span>
                      <ActionButton
                        disabled={busy || !data.hasNextPage}
                        onClick={() => selectPosting(postingId, page + 1)}
                      >
                        {t("다음")}
                      </ActionButton>
                    </div>
                    {candidate && (
                      <>
                        <p className="recruitingCandidate">
                          {candidate.name} / {candidate.email} /{" "}
                          {t(stageLabel[candidate.stage])}
                          {candidate.interviewAt &&
                            " / " +
                              seoulClock.format(
                                new Date(candidate.interviewAt),
                              )}
                          {candidate.employeeNo &&
                            " / " +
                              t("사번") +
                              " " +
                              candidate.employeeNo +
                              " / " +
                              t("입사일") +
                              " " +
                              candidate.hireDate}
                        </p>
                        {(candidate.stage === "APPLIED" ||
                          candidate.stage === "INTERVIEW") && (
                          <form
                            className="workspaceFilters"
                            onChange={() => setDirty(true)}
                            onSubmit={(event) =>
                              submit(event, "scheduleInterview")
                            }
                          >
                            <TextField
                              label="면접 일시 (한국 시간)"
                              type="datetime-local"
                              name="interviewAt"
                              required
                              disabled={busy}
                              defaultValue={
                                candidate.interviewAt
                                  ? seoulClock
                                      .format(new Date(candidate.interviewAt))
                                      .replace(" ", "T")
                                  : ""
                              }
                            />
                            <ActionButton type="submit" primary disabled={busy}>
                              {t("면접 등록")}
                            </ActionButton>
                            {candidate.stage === "INTERVIEW" &&
                              candidate.interviewAt &&
                              Date.parse(candidate.interviewAt) <=
                                Date.now() && (
                                <ActionButton
                                  disabled={busy}
                                  onClick={() =>
                                    decide({
                                      action: "pass",
                                      candidateId,
                                      rowVersion: candidate.rowVersion,
                                    })
                                  }
                                >
                                  {t("합격 처리")}
                                </ActionButton>
                              )}
                            <ActionButton
                              disabled={busy}
                              onClick={() =>
                                decide({
                                  action: "reject",
                                  candidateId,
                                  rowVersion: candidate.rowVersion,
                                })
                              }
                            >
                              {t("불합격 처리")}
                            </ActionButton>
                          </form>
                        )}
                        {candidate.stage === "PASSED" && data.canHire && (
                          <form
                            className="workspaceFilters"
                            onChange={() => setDirty(true)}
                            onSubmit={(event) => submit(event, "hire")}
                          >
                            <TextField
                              label="사번"
                              name="employeeNo"
                              required
                              maxLength={20}
                              disabled={busy}
                              pattern={"[A-Za-z0-9\\-]+"}
                            />
                            <TextField
                              label="입사일"
                              name="hireDate"
                              type="date"
                              required
                              defaultValue={data.today}
                              max={data.today}
                              disabled={busy}
                            />
                            <ActionButton type="submit" primary disabled={busy}>
                              {t("사원 원장 등록")}
                            </ActionButton>
                          </form>
                        )}
                      </>
                    )}
                  </>
                )}
              </GridPanel>
            )}
          </div>
        )}
      </section>
      {guard.dialog}
    </WorkspaceShell>
  );
}
