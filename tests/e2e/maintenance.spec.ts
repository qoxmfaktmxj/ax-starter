import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("보전 작업 배정, 실적과 종료 후 설비 이력과 다음 일정을 조회한다", async ({
  page,
}) => {
  await signInWithPassword(page, "production-manager");
  await expect(page).toHaveURL("/");
  await page.goto("/maintenance");
  await expect(
    page.getByRole("heading", { name: "설비보전/서비스" }),
  ).toBeVisible();
  const code = randomUUID().slice(0, 8);
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const open = async (action: string) => {
    await button(action).click();
    return page.getByRole("group", { name: action, exact: true });
  };
  const save = async (action: string) => {
    await page
      .getByRole("group", { name: action, exact: true })
      .getByRole("button", { name: action, exact: true })
      .click();
    await expect(
      page.getByText("저장했습니다.", { exact: true }),
    ).toBeVisible();
  };
  await button("설비/이력").click();
  const equipment = await open("설비 등록");
  await equipment.getByLabel("코드").fill(code);
  await equipment.getByLabel("설비명").fill("검사 설비");
  await equipment.getByLabel("설치 위치").fill("보전 구역");
  await save("설비 등록");

  await button("예방보전").click();
  const plan = await open("예방보전 계획 등록");
  await plan.getByLabel("코드").fill(code);
  await plan
    .getByRole("combobox", { name: "설비", exact: true })
    .selectOption({ label: code + " / 검사 설비" });
  await plan.getByLabel("보전 작업명").fill("윤활 점검");
  await plan.getByLabel("첫 예정일").fill("2026-12-01");
  await plan.getByLabel("반복 주기(일)").fill("30");
  await save("예방보전 계획 등록");
  const schedule = await open("예방보전 작업 생성");
  await schedule
    .getByRole("combobox", { name: "예방보전 계획" })
    .selectOption({ label: code + " / 윤활 점검 / 2026-12-01" });
  await save("예방보전 작업 생성");

  await button("작업 접수/처리").click();
  const request = await open("서비스 접수");
  await request.getByLabel("코드").fill("SV-" + code);
  await request
    .getByRole("combobox", { name: "설비", exact: true })
    .selectOption({ label: code + " / 검사 설비" });
  await request
    .getByRole("combobox", { name: "접수 구분" })
    .selectOption("CUSTOMER");
  await request.getByLabel("요청자").fill("가상 고객");
  await request.getByLabel("작업명").fill("설비 진동 접수");
  await request.getByLabel("요청 내용").fill("출력축 진동");
  await save("서비스 접수");
  await expect(
    page.getByRole("gridcell", { name: "SV-" + code, exact: true }),
  ).toBeVisible();
  for (const action of [
    "담당자 배정",
    "작업 시작",
    "작업 실적 등록",
    "작업 종료",
  ]) {
    const form = await open(action);
    await form
      .getByRole("combobox", { name: "작업", exact: true })
      .selectOption({
        label: "PM-" + code + "-2026-12-01 / 윤활 점검",
      });
    if (action === "담당자 배정") {
      const assignee = form.getByRole("combobox", { name: "담당자" });
      const value = await assignee
        .locator("option:not([disabled])")
        .first()
        .getAttribute("value");
      await assignee.selectOption(value ?? "");
    }
    if (action === "작업 실적 등록") {
      await form.getByLabel("작업 내용").fill("윤활 보충");
      await form.getByLabel("작업 시간(분)").fill("30");
    }
    if (action === "작업 종료")
      await form.getByLabel("종료 결과").fill("시험 운전 정상");
    await save(action);
  }
  await button("예방보전").click();
  await expect(
    page.getByRole("gridcell", { name: "2026-12-31", exact: true }),
  ).toBeVisible();
  await button("설비/이력").click();
  await page
    .getByRole("combobox", { name: "이력 조회 설비" })
    .selectOption({ label: code + " / 검사 설비" });
  await expect(
    page.getByRole("gridcell", { name: "시험 운전 정상", exact: true }),
  ).toBeVisible();
});
