import { randomUUID } from "node:crypto";
import {
  expect,
  test,
  type Browser,
  type Locator,
  type Page,
} from "@playwright/test";
import { signInWithPassword } from "./login";
import { textContrast } from "./text-contrast";

// 인수 기준은 docs/superpowers/specs/2026-12-24-mes.md의 AC03과 AC11이다. 명령별 규칙은 tests/api/mes.test.ts가 본다.

async function signedIn(browser: Browser, username: string, baseURL: string) {
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  await signInWithPassword(page, username);
  const send = async (path: string, body: object) => {
    const response = await page.request.post(path, {
      headers: { Origin: baseURL },
      data: { requestId: randomUUID(), ...body },
    });
    expect(response.ok(), path + " " + (await response.text())).toBe(true);
    return ((await response.json()) as { id: string }).id;
  };
  return { context, page, send };
}
type Account = Awaited<ReturnType<typeof signedIn>>;

/** 재고/생산과 설비보전에 이미 있는 자료: 완제품 1개에 로트 추적 원료 2와 볼트 4, 공정은 절단과 조립. */
async function factory({ page, send }: Account, tag: string) {
  const { orgId } = await (await page.request.get("/api/mes/masters")).json();
  const make = (body: object) => send("/api/manufacturing", { orgId, ...body });
  const item = (code: string, name: string) =>
    make({ action: "item", code: tag + code, name, unit: "EA" });
  const raw = await item("-RAW", "가상 원료");
  const bolt = await item("-BOLT", "가상 볼트");
  const product = await item("-FG", "가상 완제품");
  const warehouse = (code: string, name: string) =>
    make({ action: "warehouse", code: tag + code, name });
  const sourceId = await warehouse("-S", "자재 창고");
  const targetId = await warehouse("-T", "제품 창고");
  for (const itemId of [raw, bolt])
    await make({
      action: "movement",
      kind: "RECEIPT",
      itemId,
      targetId: sourceId,
      quantity: "1000",
    });
  const track = (itemId: string, balances: object[]) =>
    send("/api/manufacturing/lots", {
      action: "open",
      orgId,
      itemId,
      reference: "로트 추적 시작",
      balances,
    });
  await track(raw, [
    {
      warehouseId: sourceId,
      quantity: "1000",
      lot: { code: tag + "-R7", manufacturedOn: "2026-01-01" },
    },
  ]);
  await track(product, []);
  const center = (code: string, name: string) =>
    make({ action: "workCenter", code: tag + code, name });
  const cutting = await center("-C1", "절단장");
  const assembly = await center("-C2", "조립장");
  const bomId = await make({
    action: "bom",
    code: tag + "-B",
    productId: product,
    materials: [
      { itemId: raw, quantity: "2" },
      { itemId: bolt, quantity: "4" },
    ],
  });
  const routingId = await make({
    action: "routing",
    code: tag + "-R",
    bomId,
    operations: [
      { workCenterId: cutting, name: "절단" },
      { workCenterId: assembly, name: "조립" },
    ],
  });
  const saw = await send("/api/maintenance", {
    action: "equipment",
    orgId,
    code: tag + "-SAW",
    name: "가상 절단기",
    location: "1동",
  });
  const order = (code: string, quantity: string) =>
    make({
      action: "workOrder",
      code: tag + code,
      bomId,
      routingId,
      sourceId,
      targetId,
      quantity,
    });
  const master = (body: object) =>
    send("/api/mes/masters", { orgId, active: true, ...body });
  return { orgId, raw, bolt, routingId, cutting, assembly, saw, order, master };
}

type Plant = Awaited<ReturnType<typeof factory>>;

/** 두 공정에 같은 표준을 등록하고, 작업지시를 만들어 바로 배포하는 함수를 돌려준다. */
async function releasable({ send }: Account, plant: Plant, tag: string) {
  const times = { setupMinutes: 5, cycleSeconds: "30", instruction: "" };
  const processId = await plant.master({
    action: "process",
    code: tag,
    name: "가공",
    ...times,
  });
  await send("/api/mes/masters", {
    action: "standard",
    orgId: plant.orgId,
    routingId: plant.routingId,
    steps: [plant.raw, plant.bolt].map((id) => ({
      processId,
      ...times,
      materialIds: [id],
    })),
  });
  return async (code: string) => {
    const orderId = await plant.order(code, "10");
    await send("/api/mes/orders", {
      action: "release",
      orgId: plant.orgId,
      orderId,
    });
    return orderId;
  };
}

const terminal = ({ orgId, cutting }: Plant) =>
  `/mes-terminal?orgId=${orgId}&workCenterId=${cutting}`;
/** 다른 단말이 보내는 절단 명령. */
async function cut(account: Account, plant: Plant, code: string, body: object) {
  const { operations } = await (
    await account.page.request.get("/api" + terminal(plant).replace("-", "/"))
  ).json();
  const task = operations.find(
    (entry: { order: { code: string } }) => entry.order.code === code,
  );
  await account.send("/api/mes/terminal", {
    orgId: plant.orgId,
    operationId: task.id,
    rowVersion: task.order.rowVersion,
    ...body,
  });
}

// 채번 규칙이 없으면 로트 번호도 작업지시 코드와 같다. 첫 칸이 코드다.
const row = (page: Page, code: string) =>
  page.getByRole("gridcell", { name: code, exact: true }).first();
/** 앞선 자료로 목록이 한 쪽을 넘어도 찾기로 줄여서 고른다. */
async function pick(page: Page, code: string) {
  await page.getByLabel("목록에서 찾기").fill(code);
  await row(page, code).click();
}
const saved = (page: Page, text: string) =>
  expect(page.getByRole("status").filter({ hasText: text })).toBeVisible();

test("기준정보를 등록하고 배포한 작업을 키보드와 바코드로 실행해 입고한다", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const tag = "ME" + randomUUID().slice(0, 6).toUpperCase();
  const manager = await signedIn(browser, "production-manager", baseURL!);
  const operator = await signedIn(browser, "production-operator", baseURL!);
  const plant = await factory(manager, tag);
  await plant.order("-WO", "100");

  // 기준정보: 공정과 사유는 새로 등록하고, 설비, 작업표준, 로트 채번은 있는 항목을 골라 정한다.
  const office = manager.page;
  const button = (name: string | RegExp) =>
    office.getByRole("button", { name, exact: typeof name === "string" });
  const select = (name: string, scope: Page | Locator = office) =>
    scope.getByRole("combobox", { name, exact: true });
  const submit = async () => {
    // 앞선 저장 문구가 남아 있으면 이번 저장이 끝났는지 알 수 없다.
    await expect(office.getByText("저장했습니다.")).toHaveCount(0);
    await button("저장").click();
    await saved(office, "저장했습니다.");
  };
  await office.goto("/mes-master");
  await expect(
    office.getByRole("heading", { name: "MES 기준정보" }),
  ).toBeVisible();
  for (const [code, name, setup, cycle] of [
    ["-CUT", "절단", "10", "30"],
    ["-ASM", "조립", "5", "42.5"],
  ]) {
    await office.getByLabel("코드", { exact: true }).fill(tag + code);
    await office.getByLabel("명칭").fill(name);
    await office.getByLabel("준비 시간(분)").fill(setup);
    await office.getByLabel("개당 표준 시간(초)").fill(cycle);
    await office.getByLabel("작업 지시문").fill(name + " 순서를 지킨다");
    await submit();
  }
  await button(/^사유/).click();
  for (const [kind, code, name] of [
    ["정지", "-W", tag + " 자재 대기"],
    ["불량", "-D", tag + " 치수 불량"],
  ]) {
    await select("구분").selectOption({ label: kind });
    await office.getByLabel("코드", { exact: true }).fill(tag + code);
    await office.getByLabel("명칭").fill(name);
    if (kind === "정지")
      await office.getByLabel("손실 구분").selectOption({ label: "대기 손실" });
    await submit();
  }
  await button(/^설비/).click();
  await pick(office, tag + "-SAW");
  await select("작업장").selectOption({ label: tag + "-C1 / 절단장" });
  await submit();
  await button(/^작업표준/).click();
  await pick(office, tag + "-R");
  for (const [index, name] of ["절단", "조립"].entries()) {
    const step = office.getByRole("group", {
      name: index + 1 + ". " + name,
    });
    await select("공정", step).selectOption({
      label: tag + (index ? "-ASM" : "-CUT") + " / " + name,
    });
  }
  // 공정을 고르면 공정의 표준 시간과 지시문이 채워진다.
  await expect(office.getByLabel("개당 표준 시간(초)").nth(1)).toHaveValue(
    "42.5",
  );
  await select(tag + "-RAW / 가상 원료").selectOption({ label: "1. 절단" });
  await select(tag + "-BOLT / 가상 볼트").selectOption({ label: "2. 조립" });
  await submit();
  await button(/^로트 채번/).click();
  await pick(office, tag + "-FG");
  await office.getByLabel("접두어").fill(tag + "-");
  await submit();

  // 배포하면 규칙대로 로트 번호가 나온다.
  await office.goto("/mes");
  await button(/^배포 대기/).click();
  await pick(office, tag + "-WO");
  await button("배포").click();
  await saved(office, tag + "-WO");
  await button("진행 현황").click();
  await pick(office, tag + "-WO");
  const lot = await office
    .getByRole("gridcell", { name: new RegExp("^" + tag + "-\\d{6}-001$") })
    .innerText();

  // 여기부터 현장 단말은 마우스를 쓰지 않는다.
  const { page } = operator;
  const { keyboard } = page;
  const press = async (name: string) => {
    const target = page.getByRole("button", { name, exact: true });
    for (let step = 0; step < 20; step += 1) {
      if (await target.evaluate((e) => e === document.activeElement)) break;
      await keyboard.press("Tab");
    }
    await expect(target).toBeFocused();
    await keyboard.press("Enter");
  };
  // 바코드 입력기는 초점이 어디에 있든 글자를 빠르게 치고 Enter를 보낸다.
  const scan = async (code: string) => {
    await keyboard.type(code);
    await keyboard.press("Enter");
  };
  // 대화상자가 열리면 첫 입력에 초점이 온다.
  const typeInto = async (label: string, value: string) => {
    await expect(page.getByLabel(label, { exact: true })).toBeFocused();
    await keyboard.type(value);
  };
  // 입력이 없는 대화상자는 취소에서 시작하고 다음이 실행 버튼이다.
  const confirm = async () => {
    const cancel = page.getByRole("button", { name: "취소", exact: true });
    await expect(cancel).toBeFocused();
    await keyboard.press("Tab");
    await keyboard.press("Enter");
  };
  const job = page.getByRole("region", { name: "선택한 작업" });
  const count = (label: string) =>
    job
      .getByRole("term")
      .filter({ hasText: label })
      .locator("xpath=following-sibling::dd");
  const station = (id: string) =>
    page.goto(`/mes-terminal?orgId=${plant.orgId}&workCenterId=${id}`);

  await station(plant.cutting);
  await expect(page.getByLabel("바코드")).toBeFocused();
  await scan("없는-번호");
  await expect(
    page.getByText("없는-번호 작업을 이 작업장에서 찾지 못했습니다."),
  ).toBeVisible();
  await scan(lot);
  await expect(
    job.getByRole("heading", { name: tag + "-WO / 1. 절단" }),
  ).toBeFocused();
  await expect(job.getByText("절단 순서를 지킨다")).toBeVisible();
  await press("작업 시작 가상 절단기");
  await saved(page, "작업을 시작했습니다.");
  await expect(job.getByText("가동 중")).toBeVisible();
  // 초점이 버튼에 있어도 첫 글자부터 바코드 칸이 받고, Enter가 버튼을 누르지 않는다.
  await keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "실적 보고" })).toBeFocused();
  await scan(lot);
  await expect(
    job.getByRole("heading", { name: tag + "-WO / 1. 절단" }),
  ).toBeFocused();
  await expect(page.getByLabel("바코드")).toHaveValue("");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await press("가상 원료 로트 투입");
  await expect(page.getByLabel("자재 로트 번호")).toBeFocused();
  await scan(tag + "-R7");
  await expect(page.getByLabel("투입 수량")).toBeFocused();
  await expect(page.getByLabel("투입 수량")).toHaveValue("200");
  await keyboard.press("Enter");
  await saved(page, `${tag}-R7 로트 200 EA 투입을 기록했습니다.`);

  await press("실적 보고");
  await typeInto("양품", "98");
  await keyboard.press("Tab");
  await typeInto("불량", "2");
  // 불량이 있으면 사유 없이 보고할 수 없다.
  await keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  const reason = page.getByLabel(tag + " 치수 불량");
  await reason.focus();
  await keyboard.press("Space");
  await expect(reason).toBeChecked();
  await keyboard.press("Enter");
  await saved(page, "양품 98, 불량 2 보고를 기록했습니다.");
  await expect(count("남은 수량")).toHaveText("0 EA");
  await press("공정 완료");
  await expect(
    page.getByText("양품 98 EA 전부를 다음 공정에 넘깁니다."),
  ).toBeVisible();
  await confirm();
  await saved(page, "공정을 완료했습니다.");
  await expect(job.getByText("완료", { exact: true })).toBeVisible();

  // 조립은 앞 공정 양품을 받는다. 작업지시 코드로도 연다. 정지하고 재개한다.
  await station(plant.assembly);
  await scan(tag + "-WO");
  await expect(count("작업 수량")).toHaveText("98 EA");
  await press("작업 시작");
  await saved(page, "작업을 시작했습니다.");
  await press("작업 정지");
  const stop = page.getByLabel(tag + " 자재 대기");
  await stop.focus();
  await keyboard.press("Space");
  await keyboard.press("Enter");
  await saved(page, "작업을 정지했습니다.");
  await expect(job.getByText(tag + " 자재 대기")).toBeVisible();
  await press("작업 재개");
  await saved(page, "작업을 재개했습니다.");
  // 받은 수량을 모두 보고하기 전에는 완료할 수 없다.
  await expect(job.getByRole("button", { name: "공정 완료" })).toBeDisabled();
  await press("실적 보고");
  await typeInto("양품", "98");
  await keyboard.press("Enter");
  await saved(page, "양품 98, 불량 0 보고를 기록했습니다.");

  // 잘못 보고한 수량은 생산 담당이 취소하고 현장에서 다시 보고한다.
  await button("새로고침").click();
  const history = office.getByRole("region", { name: "현장 기록" });
  await history
    .getByRole("row", { name: /조립 실적 보고 양품 98/ })
    .getByRole("button", { name: "기록 취소" })
    .click();
  await office.getByLabel("취소 사유").fill("흠집 하나를 빠뜨림");
  await office
    .getByRole("dialog")
    .getByRole("button", { name: "기록 취소" })
    .click();
  await saved(office, "기록을 취소했습니다.");
  await expect(history.getByText("취소함: 흠집 하나를 빠뜨림")).toBeVisible();
  await page.reload();
  await scan(lot);
  await expect(count("남은 수량")).toHaveText("98 EA");
  await press("실적 보고");
  await typeInto("양품", "97");
  await keyboard.press("Tab");
  await typeInto("불량", "1");
  await reason.focus();
  await keyboard.press("Space");
  await keyboard.press("Enter");
  await saved(page, "양품 97, 불량 1 보고를 기록했습니다.");
  await press("공정 완료");
  await expect(
    page.getByText(
      "마지막 공정입니다. 양품 97 EA 전부가 입고 대기로 넘어갑니다.",
    ),
  ).toBeVisible();
  await confirm();
  await saved(page, "공정을 완료했습니다.");

  // 입고하면 완제품 97, 원료 200, 볼트 392가 재고에 반영된다.
  await button("새로고침").click();
  await button("완제품 입고").click();
  await office
    .getByRole("dialog")
    .getByRole("button", { name: "완제품 입고" })
    .click();
  await saved(office, "완제품 97 EA 입고를 마쳤습니다.");
  await button(/^최근 마감/).click();
  await expect(row(office, tag + "-WO")).toBeVisible();
  const { balances, items } = await (
    await office.request.get("/api/manufacturing?orgId=" + plant.orgId)
  ).json();
  const stock = (code: string) => {
    const { id } = items.find((entry: { code: string }) => entry.code === code);
    return balances
      .filter((entry: { itemId: string }) => entry.itemId === id)
      .reduce(
        (sum: number, entry: { quantity: string }) =>
          sum + Number(entry.quantity),
        0,
      );
  };
  expect([
    stock(tag + "-FG"),
    stock(tag + "-RAW"),
    stock(tag + "-BOLT"),
  ]).toEqual([97, 800, 608]);
  // 로트 추적에서 완제품 로트가 투입한 원료 로트로 이어진다.
  await office.goto("/lot-trace");
  await office.getByLabel("로트 번호 검색").fill(lot);
  await row(office, lot).click();
  await expect(
    office
      .getByRole("region", { name: "후방 추적", exact: true })
      .getByRole("button", { name: new RegExp(tag + "-R7") }),
  ).toBeVisible();
  await manager.context.close();
  await operator.context.close();
});

test("좁은 화면에서 옆으로 넘치지 않고 두 명암에서 상태를 글자로 읽는다", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(150_000);
  const tag = "MN" + randomUUID().slice(0, 6).toUpperCase();
  const manager = await signedIn(browser, "production-manager", baseURL!);
  const operator = await signedIn(browser, "production-operator", baseURL!);
  const plant = await factory(manager, tag);
  await manager.send("/api/mes/masters", {
    action: "equipment",
    orgId: plant.orgId,
    equipmentId: plant.saw,
    workCenterId: plant.cutting,
  });
  await (
    await releasable(manager, plant, tag)
  )("-WO");
  await cut(operator, plant, tag + "-WO", {
    action: "start",
    equipmentId: plant.saw,
  });
  const office = manager.page;
  const floor = operator.page;

  // body가 가로를 잘라 내므로 문서 폭이 아니라 본문 안쪽 폭으로 잰다.
  const fits = (page: Page) =>
    expect
      .poll(() =>
        page.evaluate(
          () =>
            document.body.scrollWidth - document.documentElement.clientWidth,
        ),
      )
      .toBe(0);
  for (const [width, mode] of [
    [390, "light"],
    [320, "dark"],
  ] as const) {
    for (const { context, page } of [manager, operator]) {
      await context.addCookies([
        {
          name: "ax-appearance",
          value: `isu.${mode}.compact`,
          url: baseURL!,
        },
      ]);
      await page.setViewportSize({ width, height: 844 });
    }
    await floor.goto(terminal(plant));
    const jobs = floor.getByRole("region", { name: "작업지시 목록" });
    const job = floor.getByRole("region", { name: "선택한 작업" });
    // 좁은 화면은 목록에서 시작하고, 작업을 고르면 작업만 보인다.
    await expect(jobs).toBeVisible();
    await expect(job).toBeHidden();
    await fits(floor);
    await jobs.getByRole("button", { name: tag + "-WO" }).click();
    await expect(jobs).toBeHidden();
    const running = job.getByText("가동 중", { exact: true });
    await expect(running).toBeVisible();
    expect(await running.evaluate(textContrast)).toBeGreaterThanOrEqual(4.5);
    await fits(floor);
    // 장갑을 끼고 누르는 주요 버튼
    const report = job.getByRole("button", { name: "실적 보고" });
    expect((await report.boundingBox())!.height).toBeGreaterThanOrEqual(72);
    await job.getByRole("button", { name: "작업 정지" }).click();
    await expect(floor.getByRole("dialog")).toBeVisible();
    await fits(floor);
    await floor.keyboard.press("Escape");
    await job.getByRole("button", { name: "작업지시 목록" }).click();
    await expect(jobs).toBeVisible();

    await office.goto("/mes");
    await pick(office, tag + "-WO");
    const operationTable = office.getByRole("region", { name: "공정" });
    for (const name of ["가동 중", "앞 공정 대기"]) {
      const state = operationTable.getByText(name, { exact: true });
      await expect(state).toBeVisible();
      expect(await state.evaluate(textContrast)).toBeGreaterThanOrEqual(4.5);
    }
    await fits(office);
    await office.getByRole("button", { name: "설비 효율" }).click();
    await expect(office.getByText(tag + "-SAW")).toBeVisible();
    await fits(office);
    await office.goto("/mes-master?tab=standard");
    await pick(office, tag + "-R");
    await expect(office.getByLabel("준비 시간(분)").first()).toBeVisible();
    await fits(office);
  }
  await manager.context.close();
  await operator.context.close();
});

test("다른 단말이나 생산 담당이 바꾼 작업과 끝난 세션이 입력을 조용히 버리지 않는다", async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(150_000);
  const tag = "MX" + randomUUID().slice(0, 6).toUpperCase();
  const manager = await signedIn(browser, "production-manager", baseURL!);
  const operator = await signedIn(browser, "production-operator", baseURL!);
  const plant = await factory(manager, tag);
  const release = await releasable(manager, plant, tag);
  await release("-W1");
  await release("-W2");
  const cancelled = await release("-W3");
  const reasonId = await plant.master({
    action: "reason",
    kind: "STOP",
    loss: "WAIT",
    code: tag,
    name: tag + " 대기",
  });
  const first = (body: object) => cut(manager, plant, tag + "-W1", body);
  await first({ action: "start" });
  await first({
    action: "feed",
    itemId: plant.raw,
    lotCode: tag + "-R7",
    quantity: "20",
  });
  await first({ action: "stop", reasonId, note: "" });

  const floor = operator.page;
  const office = manager.page;
  const job = floor.getByRole("region", { name: "선택한 작업" });
  // 창으로 돌아오면 다시 읽는다. 15초를 기다리지 않는다.
  const refresh = async () => {
    const answer = floor.waitForResponse(/\/api\/mes\/terminal/);
    await floor.evaluate(() => window.dispatchEvent(new Event("focus")));
    await answer;
  };
  await floor.goto(terminal(plant));
  const heading = (code: string) =>
    job.getByRole("heading", { name: tag + code + " / 1. 절단" });
  await expect(heading("-W1")).toBeVisible();
  // 이미 필요한 만큼 투입했으면 수량을 비워 두고 직접 적게 한다.
  await job.getByRole("button", { name: "가상 원료 로트 투입" }).click();
  await expect(floor.getByLabel("투입 수량")).toHaveValue("");
  await floor.keyboard.press("Escape");
  await floor.reload();

  // 고르지 않은 채 연 첫 작업에 입력하는 동안 다른 단말이 다른 작업을 시작해 순서가 바뀐다.
  await job.getByRole("button", { name: "실적 보고" }).click();
  const good = floor.getByLabel("양품", { exact: true });
  await good.fill("4");
  await cut(manager, plant, tag + "-W2", { action: "start" });
  await refresh();
  await expect(floor.locator(".mesJobs li").first()).toContainText(tag + "-W2");
  await expect(good).toHaveValue("4");
  const submit = floor.getByRole("button", { name: "보고", exact: true });
  await submit.click();
  await saved(floor, "양품 4, 불량 0 보고를 기록했습니다.");
  await expect(heading("-W1")).toBeVisible();

  // 보던 작업의 배포가 취소되면 다른 작업으로 바뀐 까닭을 알린다.
  await floor.getByRole("button", { name: tag + "-W3" }).click();
  await expect(heading("-W3")).toBeVisible();
  await manager.send("/api/mes/orders", {
    action: "withdraw",
    orgId: plant.orgId,
    orderId: cancelled,
    rowVersion: 1,
  });
  await refresh();
  await saved(floor, "보던 작업이 목록에서 빠졌습니다.");
  await expect(heading("-W3")).toHaveCount(0);

  // 세션이 끝나면 적던 값을 복사할 수 있게 남긴다. 화면 요청만 401로 바꾼다.
  const expire = (page: Page, path: string) =>
    page.route(
      (url) => url.pathname === path,
      (route) =>
        route.fulfill({
          status: 401,
          json: { code: "UNAUTHENTICATED", message: "로그인이 필요합니다" },
        }),
    );
  const expired = (page: Page) =>
    expect(page.getByRole("heading", { name: /세션이 만료되었습니다/ }));
  await floor.getByRole("button", { name: tag + "-W1" }).click();
  await job.getByRole("button", { name: "실적 보고" }).click();
  await good.fill("6");
  await expire(floor, "/api/mes/terminal");
  await submit.click();
  await expired(floor).toBeVisible();
  await expect(floor.getByLabel("내용")).toHaveValue(/"good":"6"/);

  await office.goto("/mes");
  await pick(office, tag + "-W1");
  await office
    .getByRole("row", { name: /실적 보고 양품 4/ })
    .getByRole("button", { name: "기록 취소" })
    .click();
  await office.getByLabel("취소 사유").fill("수량을 잘못 셈");
  await expire(office, "/api/mes/orders");
  await office
    .getByRole("dialog")
    .getByRole("button", { name: "기록 취소" })
    .click();
  await expired(office).toBeVisible();
  await expect(office.getByLabel("내용")).toHaveValue("수량을 잘못 셈");

  // 근무 시간 밖에서만 멈춰 0분인 정지도 빈 막대를 그린다.
  await office.unrouteAll();
  await manager.send("/api/mes/masters", {
    action: "equipment",
    orgId: plant.orgId,
    equipmentId: plant.saw,
    workCenterId: plant.cutting,
  });
  await office.route(/\/api\/mes\/performance/, async (route) => {
    const response = await route.fetch();
    const stops = [
      { id: reasonId, name: "근무 밖", loss: "WAIT", count: 1, seconds: 0 },
    ];
    await route.fulfill({
      response,
      json: { ...(await response.json()), stops },
    });
  });
  await office.goto("/mes");
  await office.getByRole("button", { name: "설비 효율" }).click();
  const stop = office.getByRole("listitem").filter({ hasText: "근무 밖" });
  await expect(stop).toContainText("0분 / 1회");
  await expect(stop.locator(".mesBar")).toHaveCSS(
    "background-image",
    /gradient/,
  );
  await manager.context.close();
  await operator.context.close();
});

test("한 쪽을 넘는 목록을 찾기로 줄이고, 그동안 고른 행과 고치던 값을 지킨다", async ({
  browser,
  baseURL,
}) => {
  const tag = "MF" + randomUUID().slice(0, 6).toUpperCase();
  const manager = await signedIn(browser, "production-manager", baseURL!);
  const { page } = manager;
  const { orgId } = await (await page.request.get("/api/mes/masters")).json();
  const code = (index: number) => `${tag}-${index}`;
  for (let index = 11; index < 22; index++)
    await manager.send("/api/mes/masters", {
      action: "reason",
      orgId,
      active: true,
      kind: "DEFECT",
      code: code(index),
      name: "가상 사유 " + index,
    });
  await page.goto("/mes-master?tab=reason");
  const find = page.getByLabel("목록에서 찾기");
  await find.fill(tag.toLowerCase());
  await row(page, code(11)).click();
  await expect(row(page, code(21))).toHaveCount(0);
  const name = page.getByLabel("명칭");
  await expect(name).toHaveValue("가상 사유 11");
  await name.fill("고치던 이름");

  // 둘째 쪽을 보다가 찾아도 결과가 첫 쪽에 나온다.
  await page.getByRole("button", { name: "다음 페이지" }).click();
  await expect(row(page, code(21))).toBeVisible();
  await find.fill("사유 12");
  await expect(row(page, code(12))).toBeVisible();
  await expect(row(page, code(21))).toHaveCount(0);
  await find.fill("없는 코드");
  await expect(page.getByText("조회 결과가 없습니다.")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(name).toHaveValue("고치던 이름");
  await find.fill(tag);
  await expect(row(page, code(11))).toBeVisible();
  await manager.context.close();
});
