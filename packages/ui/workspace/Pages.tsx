"use client";
import { formatMessage, useLanguage } from "../i18n/LanguageProvider";
import { ActionButton } from "./Workspace";
import "./panels.css";

/**
 * 서버가 나눠 준 목록의 이전/다음. 첫 쪽이고 다음 쪽이 없으면 그리지 않는다.
 * label을 주면 이름 있는 탐색 영역이 된다. 선택 초기화나 이동 확인은 change에서 한다.
 */
export function Pages({
  page,
  hasNext,
  change,
  busy = false,
  label,
  className = "",
}: {
  page: number;
  hasNext: boolean;
  change: (page: number) => void;
  busy?: boolean;
  label?: string;
  className?: string;
}) {
  const { t } = useLanguage();
  if (page <= 1 && !hasNext) return null;
  const Box = label ? "nav" : "div";
  return (
    <Box
      className={("inboxActions " + className).trim()}
      aria-label={label && t(label)}
    >
      <ActionButton
        disabled={busy || page <= 1}
        onClick={() => change(page - 1)}
      >
        {t("이전")}
      </ActionButton>
      <span className="workspacePageNumber">
        {formatMessage(t("{0}쪽"), [page])}
      </span>
      <ActionButton
        disabled={busy || !hasNext}
        onClick={() => change(page + 1)}
      >
        {t("다음")}
      </ActionButton>
    </Box>
  );
}
