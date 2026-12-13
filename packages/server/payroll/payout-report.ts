import ExcelJS from "exceljs";
import type { PayrollPayout } from "../../contracts/payroll";
import { BRAND_NAME } from "../../core/brand";
import { spreadsheetText } from "../../core/spreadsheet";

type PayoutReport = Pick<
  PayrollPayout,
  "organization" | "month" | "rows" | "totals"
>;

// Excel stores only 15 significant decimal digits in its numeric cells.
const amount = (value: string): string | number =>
  value.replace(/^-/, "").length <= 15 ? Number(value) : value;

export async function renderPayrollPayout(
  report: PayoutReport,
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = BRAND_NAME;
  const sheet = workbook.addWorksheet("급여 지급 대사표", {
    views: [{ state: "frozen", ySplit: 8 }],
  });
  sheet.columns = [15, 26, 15, 20, 20, 20, 20, 15, 22, 14].map((width) => ({
    width,
  }));
  sheet.addRow(["급여 지급 대사표"]);
  sheet.getRow(1).font = { bold: true, size: 16 };
  sheet.addRow([
    "귀속월",
    report.month,
    "조직코드",
    spreadsheetText(report.organization.code),
    "조직",
    spreadsheetText(report.organization.name),
  ]);
  sheet.addRow(["은행 이체 전 확인 자료", "금액 단위 / 원"]);
  sheet.addRow([]);
  sheet.addRow([
    "확정 인원",
    "지급 합계",
    "공제 합계",
    "실지급 합계",
    "전표 미지급급여 합계",
    "차이",
  ]);
  const { totals } = report;
  const summary = sheet.addRow([
    totals.count,
    amount(totals.gross),
    amount(totals.deductions),
    amount(totals.net),
    amount(totals.ledgerPayable),
    totals.unmatched,
  ]);
  for (const i of [2, 3, 4, 5]) summary.getCell(i).numFmt = "#,##0";
  sheet.addRow([]);
  sheet.addRow([
    "사번",
    "사원명",
    "지급 예정일",
    "총지급액",
    "공제액",
    "실지급 예정액",
    "급여 전표 번호",
    "전기일",
    "전표 미지급급여",
    "대사 결과",
  ]);
  for (const i of [5, 8]) {
    const header = sheet.getRow(i);
    header.font = { bold: true, color: { argb: "FF182230" } };
    header.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFE8EDF4" },
    };
  }
  for (const row of report.rows) {
    const values = sheet.addRow([
      spreadsheetText(row.employeeNo),
      spreadsheetText(row.employeeName),
      row.payDate,
      amount(row.gross),
      amount(row.deductions),
      amount(row.net),
      row.journalNo,
      row.postingDate,
      row.ledgerPayable === null ? null : amount(row.ledgerPayable),
      "일치",
    ]);
    for (const i of [4, 5, 6, 9]) values.getCell(i).numFmt = "#,##0";
  }
  sheet.autoFilter = {
    from: { row: 8, column: 1 },
    to: { row: 8, column: 10 },
  };
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
