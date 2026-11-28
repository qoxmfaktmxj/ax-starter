"use client";
import {
  formatMessage,
  useLanguage,
} from "../../../../packages/ui/i18n/LanguageProvider";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { authClient } from "../../auth-client";
import {
  ActionButton,
  TextField,
  WorkspaceShell,
} from "@/packages/ui/workspace/Workspace";
import { WorkspaceIcon } from "@/packages/ui/workspace/WorkspaceIcon";
import type {
  Delivery,
  MailBox,
  MailDetail,
  MailPage,
  MailRow,
} from "@/packages/contracts/mail";
import { useWorkspaceUser } from "../useWorkspaceUser";
import { clientUuid } from "../clientUuid";
import { postJson, useRemote } from "../approvals/client";
import "./mail.css";

const folders = { inbox: "받은편지함", sent: "보낸편지함" };
const delivery: Record<Delivery, string> = {
  submitting: "전송 처리 중",
  accepted: "메일 서버 접수",
  failed: "전송 실패",
  unknown: "접수 여부 확인 필요",
};
const blank = {
  recipient: "",
  subject: "",
  body: "",
  inReplyTo: null as string | null,
};

export default function Mail() {
  const { t, dateFormat } = useLanguage();
  const { me, authError } = useWorkspaceUser();
  const [box, setBox] = useState<MailBox>("inbox"),
    [page, setPage] = useState(1);
  const [draft, setDraft] = useState<typeof blank | null>(null),
    [detail, setDetail] = useState<MailDetail | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const locked = useRef(false),
    attempt = useRef({ payload: "", key: "" });
  const canMail = me?.permissions.includes("mail.use");
  const list = useRemote<MailPage>(
    canMail ? "/api/mail?box=" + box + "&page=" + page : null,
  );
  const dirty = Boolean(
    draft && (draft.body || draft.subject || draft.recipient),
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const view = draft ? "compose" : detail ? "message" : "list";
  useEffect(() => {
    heading.current?.focus();
  }, [view]);
  useEffect(() => {
    if (!dirty) return;
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = "";
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  function leave() {
    return (
      !locked.current &&
      (!dirty || window.confirm(t("작성 중인 메일을 버릴까요?")))
    );
  }
  function reset(next: MailBox) {
    setBox(next);
    setPage(1);
    setDetail(null);
    setDraft(null);
    setError("");
    setNotice("");
    list.reload();
  }
  async function open(row: MailRow) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      setDetail(
        await postJson<MailDetail>("/api/mail/open", { box, id: row.id }),
      );
      list.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  function compose(reply?: MailDetail) {
    attempt.current = { payload: "", key: "" };
    setError("");
    setNotice("");
    setDetail(null);
    setDraft(
      reply
        ? {
            recipient: reply.replyAddress ?? reply.address,
            subject: (/^re:/i.test(reply.subject)
              ? reply.subject
              : "Re: " + reply.subject
            ).slice(0, 200),
            body: "",
            inReplyTo: reply.messageId ?? null,
          }
        : { ...blank },
    );
  }
  async function send(event: FormEvent) {
    event.preventDefault();
    if (!draft || locked.current) return;
    const payload = JSON.stringify(draft);
    if (payload !== attempt.current.payload)
      attempt.current = { payload, key: clientUuid() };
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await postJson<MailRow>("/api/mail", {
        ...draft,
        requestId: attempt.current.key,
      });
      if (result.state === "failed") {
        attempt.current = { payload: "", key: "" };
        setError(
          "메일 서버가 발송 요청을 받지 못했습니다. 주소와 연결 설정을 확인하고 다시 보내세요.",
        );
        return;
      }
      reset("sent");
      setNotice(
        result.state === "accepted"
          ? "메일 서버가 발송 요청을 접수했습니다."
          : "보낸편지함에서 접수 상태를 확인하세요.",
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  if (!canMail)
    return (
      <main className="workspaceAuth">
        <p role={t(authError) || me ? "alert" : "status"}>
          {t(authError) ||
            (me ? "메일 사용 권한이 없습니다." : "계정을 확인하고 있습니다.")}
        </p>
        <a href="/">{t("그룹웨어 홈")}</a>
      </main>
    );
  return (
    <WorkspaceShell
      scopeLabel="내 메일함"
      onSignOut={() => {
        if (leave())
          void authClient
            .signOut()
            .then(() => window.location.assign("/login"));
      }}
      menu={Object.entries(folders).map(([key, label]) => ({
        label,
        icon: key === "inbox" ? "inbox" : "mail",
        active: key === box && !draft,
        onSelect: () => {
          if (leave()) reset(key as MailBox);
        },
      }))}
    >
      <section className="workspaceMain mailWorkspace">
        <header className="workspaceHeader">
          <div>
            <h1>{t("메일")}</h1>
            {list.data && <p className="mailAddress">{list.data.address}</p>}
          </div>
          {!draft && (
            <ActionButton primary disabled={busy} onClick={() => compose()}>
              <WorkspaceIcon name="edit" />
              {t("메일 쓰기")}
            </ActionButton>
          )}
        </header>
        <div className="workReading mailPanel">
          {notice && <p role="status">{t(notice)}</p>}
          {error && (
            <p role="alert" className="mailError">
              {t(error)}
            </p>
          )}
          {draft ? (
            <form onSubmit={send}>
              <h2 tabIndex={-1} ref={heading}>
                {draft.inReplyTo ? t("답장 쓰기") : t("새 메일")}
              </h2>
              <fieldset disabled={busy}>
                <TextField
                  label={t("받는 사람")}
                  type="email"
                  required
                  maxLength={254}
                  placeholder="name@example.com"
                  value={draft.recipient}
                  onChange={(e) =>
                    setDraft({ ...draft, recipient: e.target.value })
                  }
                />
                <TextField
                  label={t("제목")}
                  required
                  maxLength={200}
                  value={draft.subject}
                  onChange={(e) =>
                    setDraft({ ...draft, subject: e.target.value })
                  }
                />
                <label className="mailBodyField">
                  {t("본문")}
                  <textarea
                    required
                    maxLength={50000}
                    rows={9}
                    value={draft.body}
                    onChange={(e) =>
                      setDraft({ ...draft, body: e.target.value })
                    }
                  />
                </label>
              </fieldset>
              <div className="mailTools">
                <ActionButton
                  primary
                  type="submit"
                  pending={busy}
                  pendingLabel={t("보내는 중")}
                >
                  {t("보내기")}
                </ActionButton>
                <ActionButton
                  disabled={busy}
                  onClick={() => {
                    if (leave()) reset(box);
                  }}
                >
                  {t("취소")}
                </ActionButton>
              </div>
            </form>
          ) : detail ? (
            <article>
              <h2 tabIndex={-1} ref={heading}>
                {detail.subject}
              </h2>
              <p className="mailAddress">
                {box === "inbox" ? t("보낸 사람") : t("받는 사람")}{" "}
                {detail.address} / {dateFormat.format(new Date(detail.date))}
              </p>
              <p className="mailBody">{detail.body}</p>
              <div className="mailTools">
                {box === "inbox" && (
                  <ActionButton primary onClick={() => compose(detail)}>
                    {t("답장")}
                  </ActionButton>
                )}
                <ActionButton
                  onClick={() => {
                    setDetail(null);
                    setError("");
                  }}
                >
                  {t("목록으로")}
                </ActionButton>
              </div>
            </article>
          ) : (
            <>
              <div className="mailTools mailListHeader">
                <h2>{t(folders[box])}</h2>
                <ActionButton disabled={busy} onClick={list.reload}>
                  {t("새로고침")}
                </ActionButton>
              </div>
              <div
                className="mailTools"
                role="group"
                aria-label={t("편지함 선택")}
              >
                {(Object.keys(folders) as MailBox[]).map((key) => (
                  <ActionButton
                    key={key}
                    aria-pressed={box === key}
                    disabled={busy}
                    onClick={() => reset(key)}
                  >
                    {t(folders[key])}
                  </ActionButton>
                ))}
              </div>
              {list.error ? (
                <p role="alert" className="mailError">
                  {t(list.error)}
                </p>
              ) : !list.data ? (
                <p role="status">{t("편지를 불러오고 있습니다.")}</p>
              ) : !list.data.rows.length ? (
                <p className="mailEmpty">
                  {box === "inbox"
                    ? t("받은 메일이 없습니다.")
                    : t("보낸 메일이 없습니다.")}
                </p>
              ) : (
                <ul className="mailRows">
                  {list.data.rows.map((row) => (
                    <li key={row.id}>
                      <button
                        type="button"
                        onClick={() => void open(row)}
                        disabled={busy}
                      >
                        <strong>{row.subject}</strong>
                        <span>{row.address}</span>
                        <small>
                          {row.unread
                            ? t("안 읽음")
                            : row.state
                              ? t(delivery[row.state])
                              : t("읽음")}{" "}
                          / {dateFormat.format(new Date(row.date))}
                        </small>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {(page > 1 || list.data?.hasNext) && (
                <div className="mailTools">
                  <ActionButton
                    disabled={busy || page === 1}
                    onClick={() => setPage(page - 1)}
                  >
                    {t("이전")}
                  </ActionButton>
                  <span>{formatMessage(t("{0}쪽"), [page])}</span>
                  <ActionButton
                    disabled={busy || !list.data?.hasNext}
                    onClick={() => setPage(page + 1)}
                  >
                    {t("다음")}
                  </ActionButton>
                </div>
              )}
            </>
          )}
        </div>
      </section>
    </WorkspaceShell>
  );
}
