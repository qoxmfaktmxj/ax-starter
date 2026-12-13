import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { renderPayrollPayout } from "../../packages/server/payroll/payout-report";

describe("급여 지급 대사표 xlsx", () => {
  it("자유 입력 문자열이 수식으로 저장되지 않는다", async () => {
    const buffer = await renderPayrollPayout({
      organization: { id: "org", code: "=ORG", name: "+조직" },
      month: "2026-11",
      totals: {
        count: 1,
        gross: "1000",
        deductions: "100",
        net: "900",
        ledgerPayable: "900",
        unmatched: 0,
      },
      rows: [
        {
          employeeNo: "@E1",
          employeeName: '=HYPERLINK("http://example.invalid")',
          payDate: "2026-11-25",
          gross: "1000",
          deductions: "100",
          net: "900",
          journalNo: "JV-00000001",
          postingDate: "2026-11-25",
          ledgerPayable: "900",
          reconciliation: "matched",
        },
      ],
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as never);
    const cells: unknown[] = [];
    workbook.worksheets[0].eachRow((row) =>
      row.eachCell((cell) => cells.push(cell.value)),
    );
    expect(
      cells.some((v) => typeof v === "object" && v && "formula" in v),
    ).toBe(false);
    expect(cells).toContain("'=ORG");
    expect(cells).toContain("'+조직");
    expect(cells).toContain("'@E1");
    expect(cells).toContain('\'=HYPERLINK("http://example.invalid")');
  });
});
