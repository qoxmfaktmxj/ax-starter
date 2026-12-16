import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { signInWithPassword } from "./login";
import { employeeFlow } from "../clients/employee-flow";

test("검색한 사원을 행에서 선택해 상세에서 수정하고 다시 조회한다", async ({
  page,
  baseURL,
}) => {
  await signInWithPassword(page, "org-manager");
  await employeeFlow(page, baseURL!, "E003");
});
test("동시 수정 충돌은 입력을 유지하고 최신 상세를 다시 불러온다", async ({
  page,
  baseURL,
}) => {
  await signInWithPassword(page, "org-manager");
  await page.goto("/employees");
  const row = page
    .getByRole("row")
    .filter({ has: page.getByRole("gridcell", { name: "E002", exact: true }) });
  await row.getByRole("gridcell", { name: "E002", exact: true }).click();
  const id = await row.getAttribute("row-id");
  const detail = page.getByRole("complementary", { name: "상세와 작업" });
  await detail.getByRole("button", { name: "수정", exact: true }).click();
  const form = page.getByRole("dialog", { name: "사원 정보 수정" });
  await expect(form.getByLabel("월급")).toHaveCount(0);
  const current = async () =>
    (await page.request.get("/api/employees/" + id)).json();
  const otherUpdate = async (position: string, rowVersion: number) => {
    const r = await page.request.post("/api/employees/batch", {
      headers: { Origin: baseURL! },
      data: {
        requestId: randomUUID(),
        changes: [
          { kind: "update", rowId: id, rowVersion, values: { position } },
        ],
      },
    });
    expect(r.status()).toBe(200);
  };
  const original = await current();
  await otherUpdate("선행 변경", original.rowVersion);
  try {
    await form.getByLabel("직책").fill("입력 보존");
    await form.getByRole("button", { name: "저장", exact: true }).click();
    await expect(form.getByRole("alert")).toContainText("다른 저장");
    await expect(form.getByLabel("직책")).toHaveValue("입력 보존");
    await form.getByRole("button", { name: "최신 정보 보기" }).click();
    const discard = page.getByRole("dialog", {
      name: "수정한 내용을 버릴까요?",
    });
    await expect(discard.getByRole("button", { name: "취소" })).toBeFocused();
    await expect(page.locator(".employeeEditPopup")).toHaveCSS(
      "filter",
      "brightness(0.4)",
    );
    await page.keyboard.press("Escape");
    await expect(discard).toHaveCount(0);
    await expect(form.getByLabel("직책")).toHaveValue("입력 보존");
    const reload = form.getByRole("button", { name: "최신 정보 보기" });
    await expect(reload).toBeFocused();
    await reload.click();
    await discard.getByRole("button", { name: "확인", exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(detail.locator(".detailCard")).toContainText("선행 변경");
  } finally {
    await otherUpdate(original.position, (await current()).rowVersion);
  }
});
test("저장 응답 유실 후 같은 요청을 재전송해 한 번만 반영한다", async ({
  page,
  baseURL,
}) => {
  await signInWithPassword(page, "hr-admin");
  await page.goto("/employees");
  const row = page
    .getByRole("row")
    .filter({ has: page.getByRole("gridcell", { name: "E005", exact: true }) });
  await row.getByRole("gridcell", { name: "E005", exact: true }).click();
  const id = await row.getAttribute("row-id");
  const original = await (
    await page.request.get("/api/employees/" + id)
  ).json();
  await page.getByRole("button", { name: "수정", exact: true }).click();
  const form = page.getByRole("dialog", { name: "사원 정보 수정" });
  await expect(form.getByLabel("월급")).toBeVisible();
  await expect(form.getByLabel("월급")).toHaveAttribute("readonly", "");
  await form.getByLabel("직책").fill("재시도 검증");
  const requests: string[] = [];
  await page.route("**/api/employees/batch", async (route) => {
    requests.push(route.request().postDataJSON().requestId);
    if (requests.length === 1) {
      expect((await route.fetch()).status()).toBe(200);
      await route.abort();
    } else await route.continue();
  });
  try {
    await form.getByRole("button", { name: "저장", exact: true }).click();
    await expect(form.getByRole("alert")).toContainText("같은 요청");
    await form.getByRole("button", { name: "저장", exact: true }).click();
    await expect(form).toHaveCount(0);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toBe(requests[0]);
    const result = await (
      await page.request.get("/api/employees/" + id)
    ).json();
    expect(result.rowVersion).toBe(original.rowVersion + 1);
  } finally {
    const result = await (
      await page.request.get("/api/employees/" + id)
    ).json();
    const r = await page.request.post("/api/employees/batch", {
      headers: { Origin: baseURL! },
      data: {
        requestId: randomUUID(),
        changes: [
          {
            kind: "update",
            rowId: id,
            rowVersion: result.rowVersion,
            values: { position: original.position },
          },
        ],
      },
    });
    expect(r.status()).toBe(200);
  }
});
test("사원 상세에서 해당 사원의 효력일별 급여 기준을 연다", async ({
  page,
}) => {
  await signInWithPassword(page, "hr-admin");
  await expect(page).toHaveURL("/");
  await page.goto("/employees");
  const row = page
    .getByRole("row")
    .filter({ has: page.getByRole("gridcell", { name: "E005", exact: true }) });
  await row.getByRole("gridcell", { name: "E005", exact: true }).click();
  const id = await row.getAttribute("row-id");
  await page
    .getByRole("button", { name: "급여 기준 보기", exact: true })
    .click();
  await expect(page).toHaveURL("/pay-profiles?employeeId=" + id);
  await expect(
    page.getByRole("region", { name: "기준일 적용 급여", exact: true }),
  ).toContainText("E005");
});
