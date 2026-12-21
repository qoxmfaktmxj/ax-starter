import { leaveWorkspace } from "../leaveWorkspace";
import { useLanguage } from "@/packages/ui/i18n/LanguageProvider";
import { useRef, useState } from "react";
import type { ApprovalResult } from "@/packages/contracts/approvals";
import type { EducationReview } from "@/packages/contracts/education-requests";
import { ActionButton } from "@/packages/ui/workspace/Workspace";
import { clientUuid } from "../clientUuid";
import { useRemote, postJson, RequestFailure } from "@/packages/ui/request";

export function SubmitReview({
  draft,
  course,
  reason,
  onPending,
  onUnauthorized,
}: {
  course: { code: string; name: string };
  reason: string;
  onUnauthorized: () => void;
  onPending: (pending: boolean) => void;
  draft: { id: string; rowVersion: number };
}) {
  const { t } = useLanguage();
  const path = "/api/requests/" + draft.id;
  const review = useRemote<EducationReview>(path + "/review", onUnauthorized);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const key = useRef(""),
    inFlight = useRef(false);
  const stale =
    !!review.data &&
    (review.data.rowVersion !== draft.rowVersion ||
      review.data.courseCode !== course.code ||
      review.data.courseName !== course.name ||
      review.data.reason !== reason);
  async function submit() {
    const data = review.data;
    if (!data || inFlight.current || stale) return;
    inFlight.current = true;
    onPending(true);
    setBusy(true);
    setError("");
    key.current ||= clientUuid();
    try {
      const res = await postJson<ApprovalResult>(
        path + "/submit",
        {
          requestId: key.current,
          rowVersion: data.rowVersion,
          reviewToken: data.reviewToken,
        },
        onUnauthorized,
      );
      leaveWorkspace("/approvals?box=mine&id=" + res.id);
    } catch (err) {
      if (err instanceof RequestFailure && err.approvalId) {
        leaveWorkspace("/approvals?box=mine&id=" + err.approvalId);
        return;
      }
      if (err instanceof RequestFailure && err.status < 500) {
        key.current = "";
        review.reload();
      }
      setError(
        err instanceof RequestFailure
          ? err.message
          : "결과를 확인하지 못했습니다. 같은 신청을 다시 상신하세요.",
      );
    } finally {
      inFlight.current = false;
      onPending(false);
      setBusy(false);
    }
  }
  return (
    <section aria-label={t("상신 결재선")}>
      {review.error ? (
        <p role="alert">
          {t(review.error)}{" "}
          <ActionButton onClick={review.reload}>
            {t("결재선 다시 확인")}
          </ActionButton>
        </p>
      ) : !review.data ? (
        <p role="status">{t("결재선을 확인하고 있습니다.")}</p>
      ) : stale ? (
        <p role="alert">
          {t(
            "다른 화면에서 수정한 초안입니다. 목록에서 최신 초안을 다시 여세요.",
          )}
        </p>
      ) : (
        <>
          <ol>
            {review.data.steps.map((s) => (
              <li key={s.label}>
                {s.label} / {s.name}
              </li>
            ))}
          </ol>
          <ActionButton
            primary
            pending={busy}
            pendingLabel={t("상신 중")}
            onClick={() => void submit()}
          >
            {t("상신하기")}
          </ActionButton>
        </>
      )}
      {error && <p role="alert">{t(error)}</p>}
    </section>
  );
}
