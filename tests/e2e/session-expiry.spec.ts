import { expect, test, type Page } from "@playwright/test";
import { signInWithPassword } from "./login";

const openManagedEmployee = async (page: Page) => {
  await page.getByRole("button", { name: "인사기록 관리" }).click();
  await page.getByRole("textbox", { name: "사번/성명" }).fill("E003");
  await page.getByRole("button", { name: "조회", exact: true }).click();
  await page
    .getByRole("combobox", { name: "대상 사원" })
    .selectOption({ index: 1 });
};
const screens: {
  path: string;
  open?: (page: Page) => Promise<void>;
  inputs: Record<string, string>;
  selects?: string[];
  save: string;
}[] = [
  {
    path: "hr-register",
    inputs: { 코드: "EXPIRED", 명칭: "만료 시험" },
    save: "기준 등록",
  },
  {
    path: "retirement",
    inputs: { 코드: "EXPIRED", 항목명: "만료 시험" },
    save: "기준 등록",
  },
  {
    path: "leave",
    open: (page) =>
      page.getByRole("button", { name: "휴가 승인/부여" }).click(),
    inputs: { 코드: "EXPIRED", 명칭: "만료 시험", "사용 단위 (분)": "30" },
    save: "기준 등록",
  },
  {
    path: "recruiting",
    inputs: { 코드: "EXPIRED", 공고명: "만료 시험", 직책: "담당" },
    selects: ["채용 조직"],
    save: "공고 등록",
  },
  {
    path: "personnel",
    open: openManagedEmployee,
    inputs: { 근무처: "만료 시험", 직책: "담당", 시작일: "2020-01-02" },
    selects: ["정보 원천"],
    save: "초안 저장",
  },
];

for (const { path, open, inputs, selects = [], save } of screens)
  test(`${path}: 세션이 끝나면 저장은 입력을 남기고 묻고 조회는 로그인으로 보낸다`, async ({
    page,
  }) => {
    await signInWithPassword(page, "hr-admin");
    await page.goto("/" + path);
    await open?.(page);
    for (const [label, value] of Object.entries(inputs))
      await page.getByLabel(label, { exact: true }).fill(value);
    for (const label of selects)
      await page
        .getByRole("combobox", { name: label })
        .selectOption({ index: 1 });

    // 화면 요청만 401로 바꾼다. 서버 세션과 데이터는 그대로다.
    await page.route(
      (url) => url.pathname === "/api/" + path,
      (route) =>
        route.fulfill({
          status: 401,
          json: { code: "UNAUTHENTICATED", message: "로그인이 필요합니다" },
        }),
    );
    const submit = page.getByRole("button", { name: save, exact: true });
    const dialog = page.getByRole("dialog", { name: /세션이 만료되었습니다/ });
    await submit.click();
    await dialog.getByRole("button", { name: "계속 편집" }).click();
    await expect(dialog).toHaveCount(0);
    for (const [label, value] of Object.entries(inputs))
      await expect(page.getByLabel(label, { exact: true })).toHaveValue(value);

    await submit.click();
    await dialog.getByRole("button", { name: "입력 버리고 로그인" }).click();
    await expect(page).toHaveURL("/login");

    await page.goto("/" + path);
    await expect(page).toHaveURL("/login");
  });
