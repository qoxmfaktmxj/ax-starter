// GET /api/desktop-reviewer 응답. 데스크톱 기기 연결을 승인할 브라우저 세션 상태다.
export type Reviewer =
  | { status: "sign-in" | "forbidden" }
  | { status: "ready"; account: string };
