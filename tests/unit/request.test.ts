import { afterEach, describe, expect, it, vi } from "vitest";
import {
  postJson,
  RequestFailure,
  requestJson,
} from "../../packages/ui/request";

const respond = (status: number, body?: unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(body ?? {}, { status })),
  );
afterEach(() => vi.unstubAllGlobals());

describe("requestJson", () => {
  it("성공 응답의 본문을 돌려주고 캐시를 쓰지 않는다", async () => {
    respond(200, { id: "a" });
    await expect(requestJson("/api/x")).resolves.toEqual({ id: "a" });
    expect(fetch).toHaveBeenCalledWith("/api/x", { cache: "no-store" });
  });

  it("실패 응답의 message, 상태, approvalId를 오류에 담는다", async () => {
    respond(409, {
      message: "다른 사용자가 먼저 저장했습니다.",
      approvalId: "ap1",
    });
    const failure = await requestJson("/api/x").catch((error) => error);
    expect(failure).toBeInstanceOf(RequestFailure);
    expect(failure).toMatchObject({
      message: "다른 사용자가 먼저 저장했습니다.",
      status: 409,
      approvalId: "ap1",
    });
  });

  it("본문이 JSON이 아닌 실패에는 기본 문구를 쓴다", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>", { status: 502 })),
    );
    await expect(requestJson("/api/x")).rejects.toThrow(
      "요청을 처리하지 못했습니다.",
    );
  });

  it("401이면 넘겨받은 처리기를 부른다", async () => {
    respond(401);
    const onUnauthorized = vi.fn();
    await expect(
      requestJson("/api/x", {}, onUnauthorized),
    ).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it("취소한 요청의 401에는 처리기를 부르지 않는다", async () => {
    respond(401);
    const controller = new AbortController();
    controller.abort();
    const onUnauthorized = vi.fn();
    await requestJson(
      "/api/x",
      { signal: controller.signal },
      onUnauthorized,
    ).catch(() => {});
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});

describe("postJson", () => {
  it("JSON 본문을 POST로 보낸다", async () => {
    respond(200, { ok: true });
    await postJson("/api/x", { requestId: "r1" });
    expect(fetch).toHaveBeenCalledWith("/api/x", {
      cache: "no-store",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"requestId":"r1"}',
    });
  });
});
