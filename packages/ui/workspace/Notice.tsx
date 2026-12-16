import type { ReactNode } from "react";

/**
 * 요청 결과를 알리는 한 줄. 오류는 alert, 성공과 진행은 status로 읽힌다.
 * 문구는 호출하는 쪽에서 번역해 넘긴다. 내용이 없으면 그리지 않는다.
 */
export function Notice({
  tone = "info",
  children,
}: {
  tone?: "error" | "success" | "info";
  children?: ReactNode;
}) {
  if (!children) return null;
  return (
    <p
      className="workNotice"
      data-tone={tone}
      role={tone === "error" ? "alert" : "status"}
    >
      {children}
    </p>
  );
}
