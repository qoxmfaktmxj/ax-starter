"use client";
import { Link } from "react-router-dom";
import { useRef, useState } from "react";
import type { MailDetail, MailPage } from "@/packages/contracts/mail";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { WorkspaceIcon } from "@/packages/ui/workspace/WorkspaceIcon";
import { postJson, useRemote } from "@/packages/ui/request";

export function HomeInbox() {
  const { t, dateFormat } = useLanguage();
  const inbox = useRemote<MailPage>("/api/mail?box=inbox&page=1");
  const [detail, setDetail] = useState<MailDetail | null>(null);
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState("");
  async function read(id: string) {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    setError("");
    try {
      setDetail(
        await postJson<MailDetail>("/api/mail/open", { box: "inbox", id }),
      );
      inbox.reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      lock.current = false;
      setPending(false);
    }
  }
  return (
    <section className="homeInbox" aria-labelledby="home-inbox">
      <header>
        <h2 id="home-inbox">{t("받은편지함")}</h2>
        <Link className="homeTextLink" to="/mail">
          {t("받은편지함 열기")}
        </Link>
        <Link className="homePrimary" to="/mail?compose=1">
          <WorkspaceIcon name="edit" />
          {t("메일 쓰기")}
        </Link>
      </header>
      {error && <p role="alert">{t(error)}</p>}
      {detail ? (
        <article>
          <h3>{detail.subject}</h3>
          <p>
            {detail.address} / {dateFormat.format(new Date(detail.date))}
          </p>
          <p className="homeMessageBody">{detail.body}</p>
          <ActionButton onClick={() => setDetail(null)}>
            {t("메시지 닫기")}
          </ActionButton>
        </article>
      ) : inbox.error ? (
        <div role="alert">
          {t(inbox.error)}{" "}
          <ActionButton onClick={inbox.reload}>{t("다시 조회")}</ActionButton>
        </div>
      ) : !inbox.data ? (
        <p role="status">{t("편지를 불러오고 있습니다.")}</p>
      ) : inbox.data.rows.length === 0 ? (
        <p>{t("받은 메일이 없습니다.")}</p>
      ) : (
        <ul aria-label={t("최근 받은 메일")}>
          {inbox.data.rows.slice(0, 5).map((row) => (
            <li key={row.id}>
              <button
                type="button"
                disabled={pending}
                onClick={() => void read(row.id)}
                data-unread={row.unread || undefined}
              >
                <span>{row.address}</span>
                <span>{row.subject}</span>
                <time dateTime={row.date}>
                  {dateFormat.format(new Date(row.date))}
                </time>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
