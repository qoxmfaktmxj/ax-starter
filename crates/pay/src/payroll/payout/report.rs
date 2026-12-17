//! 급여 지급 대사표. 조회 결과의 원 단위 합계와 확정 행만 출력한다.
use super::PayrollPayout;
use ax_kernel::{ApiProblem, rules::spreadsheet_text};
use rust_xlsxwriter::{DocProperties, Format, Workbook, Worksheet, XlsxError};

const TITLE: &str = "급여 지급 대사표";

pub fn render(report: &PayrollPayout) -> Result<Vec<u8>, ApiProblem> {
    workbook(report).map_err(|_| ApiProblem::internal())
}

// Excel의 숫자 정밀도는 15자리다. 그보다 큰 금액은 십진 문자열을 유지한다.
fn amount(
    sheet: &mut Worksheet,
    row: u32,
    col: u16,
    value: &str,
    fmt: &Format,
) -> Result<(), XlsxError> {
    if value.trim_start_matches('-').len() <= 15
        && let Ok(n) = value.parse::<i64>()
    {
        sheet.write_number_with_format(row, col, n as f64, fmt)?;
    } else {
        sheet.write_string_with_format(row, col, value, fmt)?;
    }
    Ok(())
}

fn workbook(report: &PayrollPayout) -> Result<Vec<u8>, XlsxError> {
    let mut book = Workbook::new();
    book.set_properties(&DocProperties::new().set_author("AX Starter"));
    let sheet = book.add_worksheet().set_name(TITLE)?;
    sheet.set_freeze_panes(8, 0)?;
    for (col, width) in [15, 26, 15, 20, 20, 20, 20, 15, 22, 14]
        .into_iter()
        .enumerate()
    {
        sheet.set_column_width(col as u16, width)?;
    }
    let header = Format::new()
        .set_bold()
        .set_font_color(0x182230)
        .set_background_color(0xE8EDF4);
    let money = Format::new().set_num_format("#,##0");
    sheet.write_string_with_format(0, 0, TITLE, &Format::new().set_bold().set_font_size(16))?;
    sheet.write_string(1, 0, "귀속월")?;
    sheet.write_string(1, 1, &report.month)?;
    sheet.write_string(1, 2, "조직코드")?;
    sheet.write_string(1, 3, spreadsheet_text(Some(&report.organization.code)))?;
    sheet.write_string(1, 4, "조직")?;
    sheet.write_string(1, 5, spreadsheet_text(Some(&report.organization.name)))?;
    sheet.write_string(2, 0, "은행 이체 전 확인 자료")?;
    sheet.write_string(2, 1, "금액 단위 / 원")?;
    for (col, label) in [
        "확정 인원",
        "지급 합계",
        "공제 합계",
        "실지급 합계",
        "전표 미지급급여 합계",
        "차이",
    ]
    .into_iter()
    .enumerate()
    {
        sheet.write_string_with_format(4, col as u16, label, &header)?;
    }
    let t = &report.totals;
    sheet.write_number(5, 0, t.count as f64)?;
    for (col, value) in [&t.gross, &t.deductions, &t.net, &t.ledger_payable]
        .into_iter()
        .enumerate()
    {
        amount(sheet, 5, 1 + col as u16, value, &money)?;
    }
    sheet.write_number(5, 5, t.unmatched as f64)?;
    for (col, label) in [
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
    ]
    .into_iter()
    .enumerate()
    {
        sheet.write_string_with_format(7, col as u16, label, &header)?;
    }
    for (index, r) in report.rows.iter().enumerate() {
        let row = 8 + index as u32;
        sheet.write_string(row, 0, spreadsheet_text(Some(&r.employee_no)))?;
        sheet.write_string(row, 1, spreadsheet_text(Some(&r.employee_name)))?;
        sheet.write_string(row, 2, &r.pay_date)?;
        for (col, value) in [&r.gross, &r.deductions, &r.net].into_iter().enumerate() {
            amount(sheet, row, 3 + col as u16, value, &money)?;
        }
        if let Some(no) = &r.journal_no {
            sheet.write_string(row, 6, no)?;
        }
        if let Some(date) = &r.posting_date {
            sheet.write_string(row, 7, date)?;
        }
        if let Some(payable) = &r.ledger_payable {
            amount(sheet, row, 8, payable, &money)?;
        }
        sheet.write_string(row, 9, "일치")?;
    }
    sheet.autofilter(7, 0, 7, 9)?;
    book.save_to_buffer()
}
