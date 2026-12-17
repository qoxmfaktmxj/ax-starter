import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { signInWithPassword } from "./login";

test("재고 입고부터 생산 실적과 부적합 판정까지 등록한다", async ({ page }) => {
  await signInWithPassword(page, "production-manager");
  await expect(page).toHaveURL("/");
  await page.goto("/manufacturing");
  await expect(
    page.getByRole("heading", { name: "재고/생산 관리" }),
  ).toBeVisible();
  const code = randomUUID().slice(0, 8);
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const open = async (action: string) => {
    await button(action).click();
    const fields = page.getByRole("group", { name: action, exact: true });
    await expect(fields).toBeVisible();
    return fields;
  };
  const save = async (action: string, form = action) => {
    const fields = page.getByRole("group", { name: form, exact: true });
    await fields.getByRole("button", { name: action, exact: true }).click();
    await expect(
      page
        .getByRole("status", { name: "", exact: true })
        .filter({ hasText: "저장했습니다." }),
    ).toBeVisible();
  };
  await button("기준정보").click();
  for (const suffix of ["RAW", "FG"]) {
    const fields = await open("품목 등록");
    await fields.getByLabel("코드", { exact: true }).fill(code + "-" + suffix);
    await fields.getByLabel("명칭").fill(suffix);
    await fields.getByLabel("단위").fill("kg");
    await save("품목 등록");
  }
  for (const suffix of ["IN", "OUT"]) {
    const fields = await open("창고 등록");
    await fields.getByLabel("코드", { exact: true }).fill(code + "-" + suffix);
    await fields.getByLabel("명칭").fill(suffix);
    await save("창고 등록");
  }
  const workCenter = await open("작업장 등록");
  await workCenter.getByLabel("코드", { exact: true }).fill(code);
  await workCenter.getByLabel("명칭").fill("조립 작업장");
  await save("작업장 등록");
  await expect(
    page.getByRole("grid").first().getByRole("row").nth(1),
  ).toHaveCSS("height", "28px");
  await expect(
    page.getByRole("combobox", { name: "조직", exact: true }),
  ).toHaveCSS("height", "32px");
  await button("재고").click();
  const movement = await open("재고 입출고/이동");
  await movement
    .getByRole("combobox", { name: "품목", exact: true })
    .selectOption({ label: code + "-RAW / RAW / kg" });
  await movement
    .getByRole("combobox", { name: "도착 창고", exact: true })
    .selectOption({ label: code + "-IN / IN" });
  await movement.getByLabel("수량", { exact: true }).fill("4");
  await save("재고 입출고/이동");

  await button("생산").click();
  const bom = await open("BOM 등록");
  await bom.getByLabel("코드", { exact: true }).fill(code);
  await bom
    .getByRole("combobox", { name: "완제품", exact: true })
    .selectOption({ label: code + "-FG / FG / kg" });
  await bom
    .getByRole("combobox", { name: "자재", exact: true })
    .selectOption({ label: code + "-RAW / RAW / kg" });
  await bom.getByLabel("소요 수량").fill("2");
  await save("BOM 등록");

  const routing = await open("공정 라우팅 등록");
  await routing.getByLabel("코드", { exact: true }).fill(code);
  await routing
    .getByRole("combobox", { name: "BOM", exact: true })
    .selectOption({ label: code });
  await routing.getByLabel("공정명 1").fill("조립");
  await routing
    .getByRole("combobox", { name: "작업장 1", exact: true })
    .selectOption({ label: code + " / 조립 작업장" });
  await save("공정 라우팅 등록");

  const workOrder = await open("작업지시 등록");
  await workOrder.getByLabel("코드", { exact: true }).fill(code);
  await workOrder
    .getByRole("combobox", { name: "BOM", exact: true })
    .selectOption({ label: code });
  await workOrder
    .getByRole("combobox", { name: "출발 창고", exact: true })
    .selectOption({ label: code + "-IN / IN" });
  await workOrder
    .getByRole("combobox", { name: "도착 창고", exact: true })
    .selectOption({ label: code + "-OUT / OUT" });
  await workOrder.getByLabel("수량", { exact: true }).fill("1");
  await workOrder
    .getByRole("combobox", { name: "공정 라우팅", exact: true })
    .selectOption({ label: code });
  await save("작업지시 등록");

  for (const [state, command] of [
    ["대기", "작업 시작"],
    ["진행 중", "작업 완료"],
  ]) {
    const card = await open("작업카드 처리");
    await card
      .getByRole("combobox", { name: "작업카드", exact: true })
      .selectOption({ label: code + " / 1 / 조립 / " + state });
    await save(command, "작업카드 처리");
  }

  const production = await open("생산실적 등록");
  await production
    .getByRole("combobox", { name: "작업지시", exact: true })
    .selectOption({ label: code + " / 0 / 1" });
  await production.getByLabel("수량", { exact: true }).fill("1");
  await save("생산실적 등록");
  await button("품질").click();

  const quality = await open("품질 기준 등록");
  await quality.getByLabel("코드", { exact: true }).fill(code);
  await quality
    .getByRole("combobox", { name: "검사 품목", exact: true })
    .selectOption({ label: code + "-FG / FG / kg" });
  await quality.getByLabel("항목 코드").fill("visual");
  await quality.getByLabel("항목 명칭").fill("외관");
  await save("품질 기준 등록");

  const inspection = await open("품질 검사 등록");
  const record = inspection.getByRole("combobox", {
    name: "생산 실적",
    exact: true,
  });
  await record.selectOption(
    (await record
      .locator("option")
      .filter({ hasText: code + " / " })
      .getAttribute("value")) ?? "",
  );
  await inspection
    .getByRole("combobox", { name: "품질 기준", exact: true })
    .selectOption({ label: code });
  await inspection
    .getByRole("combobox", { name: "외관", exact: true })
    .selectOption("FAIL");
  await inspection.getByLabel("외관 / 부적합 내용").fill("표면 흠집");
  await save("품질 검사 등록");
  const findings = page
    .locator("details")
    .filter({ hasText: code + " / 부적합" });
  await findings.locator("summary").click();
  await expect(
    findings.getByText("외관 / 부적합 / 부적합 / 표면 흠집"),
  ).toBeVisible();
});
