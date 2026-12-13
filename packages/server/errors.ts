import { ApiError } from "./auth/context";

// 업무 Service가 던지는 오류의 HTTP 상태와 오류 코드를 한 곳에서 정한다.
export const invalid = (message: string) =>
  new ApiError(422, "VALIDATION", message);

export const conflict = (message: string, code = "CONFLICT") =>
  new ApiError(409, code, message);

export const notFound = (message: string) =>
  new ApiError(404, "NOT_FOUND", message);

export const forbidden = (message: string) =>
  new ApiError(403, "FORBIDDEN", message);
