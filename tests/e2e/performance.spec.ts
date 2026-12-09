import { expect, test } from "@playwright/test";
import type {
  PerformanceReview,
  PerformanceWorkspace,
} from "../../packages/contracts/performance";

test("배정받은 평가를 제출하고 본인의 확정 결과를 조회한다", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let assignment: PerformanceReview = {
    id: "898c7590-a786-421d-a814-8b9670702ca1",
    cycleId: "20ff8e40-62ae-4668-a765-578941988662",
    status: "assigned",
    rowVersion: 1,
    result: null,
    snapshot: {
      title: "상반기 평가",
      beginsOn: "2026-01-01",
      endsOn: "2026-06-30",
      criteria: [
        { name: "업무 성과", description: "업무 목표를 기준으로 평가" },
      ],
      employeeNo: "E004",
      employeeName: "평가 대상",
      evaluatorNo: "E003",
      evaluatorName: "평가자",
    },
  };
  const finalized: PerformanceReview = {
    ...assignment,
    id: "7db4c6f8-f6c4-45e7-bf26-4d938c7df9d1",
    status: "finalized",
    rowVersion: 3,
    snapshot: { ...assignment.snapshot, title: "이전 평가" },
    result: { scores: [3], feedback: "확정 의견" },
  };
  await page.route("**/api/me", (route) =>
    route.fulfill({
      json: {
        actorId: "performance-test",
        dataScope: "SELF",
        permissions: ["performance.self"],
        fields: {},
      },
    }),
  );
  await page.route("**/api/performance**", async (route) => {
    if (route.request().method() === "POST") {
      const data = route.request().postDataJSON();
      expect(data).toMatchObject({
        action: "submit",
        id: assignment.id,
        rowVersion: 1,
        scores: [4],
        feedback: "가상 평가 의견",
      });
      assignment = {
        ...assignment,
        status: "submitted",
        rowVersion: 2,
        result: { scores: data.scores, feedback: data.feedback },
      };
      await route.fulfill({ json: { id: assignment.id } });
      return;
    }
    await route.fulfill({
      json: {
        today: "2026-05-02",
        organizations: [],
        cycles: [],
        reviews: [],
        assignments: [assignment],
        ownResults: [finalized],
      } satisfies PerformanceWorkspace,
    });
  });
  await page.goto("/performance");
  await page.getByRole("combobox", { name: /업무 성과/ }).selectOption("4");
  await page.getByLabel("평가 의견").fill("가상 평가 의견");
  await page.getByRole("button", { name: "평가 제출", exact: true }).click();
  await expect(page.getByText("가상 평가 의견", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "평가 제출", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "내 평가 결과", exact: true }).click();
  await page.getByText(/이전 평가/).click();
  await expect(page.getByText("확정 의견", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "평가 확정", exact: true }),
  ).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
});
