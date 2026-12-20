//! XLSX 사원명부(`renderEmployeeXlsxToFile`). 시트 이름, 열 순서와 너비, 텍스트 서식(`@`),
//! 수식 시작 문자 이스케이프, 상태 표시 이름, 작성자와 작성 시각을 TS와 맞춘다.
use super::{Columns, RenderError};
use ax_kernel::rules::spreadsheet_text;
use rust_xlsxwriter::{DocProperties, ExcelDateTime, Format, Workbook, XlsxError};
use serde_json::Value;
use std::path::Path;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;

/// TS `packages/core/brand.ts` `BRAND_NAME`.
const BRAND_NAME: &str = "AX Starter";
const SHEET_NAME: &str = "사원명부";

/// 값 열의 종류. `Text`는 셀과 열에 `@` 서식을 둔다.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// `spreadsheetText`로 수식 시작 문자를 막는 자유 입력.
    Escaped,
    /// 입사일처럼 그대로 쓰고 텍스트 서식을 두는 값.
    Text,
    /// 상태 코드를 표시 이름으로 바꾼다.
    Status,
    /// 월 급여. `monthlySalary ?? ""`를 텍스트 서식으로 쓴다.
    Salary,
}

struct Column {
    header: &'static str,
    key: &'static str,
    width: f64,
    kind: Kind,
}

fn columns(selected: Columns) -> Vec<Column> {
    let mut list = vec![
        Column {
            header: "사번",
            key: "employeeNo",
            width: 16.0,
            kind: Kind::Escaped,
        },
        Column {
            header: "이름",
            key: "name",
            width: 22.0,
            kind: Kind::Escaped,
        },
        Column {
            header: "조직",
            key: "orgName",
            width: 30.0,
            kind: Kind::Escaped,
        },
        Column {
            header: "직위",
            key: "position",
            width: 18.0,
            kind: Kind::Escaped,
        },
        Column {
            header: "입사일",
            key: "hireDate",
            width: 16.0,
            kind: Kind::Text,
        },
        Column {
            header: "상태",
            key: "status",
            width: 14.0,
            kind: Kind::Status,
        },
    ];
    if selected.email {
        list.push(Column {
            header: "이메일",
            key: "email",
            width: 28.0,
            kind: Kind::Escaped,
        });
    }
    if selected.salary {
        list.push(Column {
            header: "월 급여",
            key: "monthlySalary",
            width: 20.0,
            kind: Kind::Salary,
        });
    }
    list
}

/// JSON 값을 셀 문자열로 바꾼다. 없거나 null이면 빈 문자열이다.
fn plain(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    }
}

/// TS `employeeStatusLabel`.
pub(crate) fn status_label(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(code)) if code == "ACTIVE" => "재직".to_owned(),
        Some(Value::String(code)) if code == "LEAVE" => "휴직".to_owned(),
        Some(Value::String(code)) if code == "RETIRED" => "퇴직".to_owned(),
        other => plain(other),
    }
}

fn cell_value(row: &Value, column: &Column) -> String {
    let value = row.get(column.key);
    match column.kind {
        Kind::Escaped => {
            let text = plain(value);
            spreadsheet_text(Some(&text))
        }
        Kind::Text | Kind::Salary => plain(value),
        Kind::Status => status_label(value),
    }
}

/// `new Date(snapshotAt)`처럼 ISO 8601 시각을 UTC 작성 시각으로 바꾼다.
fn created_at(snapshot_at: &str) -> Result<ExcelDateTime, RenderError> {
    let parsed = OffsetDateTime::parse(snapshot_at, &Rfc3339)
        .map_err(|error| {
            RenderError::Invalid(anyhow::anyhow!(
                "invalid snapshotAt {snapshot_at:?}: {error}"
            ))
        })?
        .to_offset(time::UtcOffset::UTC);
    let seconds = f64::from(parsed.second()) + f64::from(parsed.millisecond()) / 1000.0;
    ExcelDateTime::from_ymd(
        u16::try_from(parsed.year()).map_err(|error| RenderError::Invalid(error.into()))?,
        u8::from(parsed.month()),
        parsed.day(),
    )
    .and_then(|date| date.and_hms(u16::from(parsed.hour()), parsed.minute(), seconds))
    .map_err(|error| RenderError::Invalid(error.into()))
}

fn write_error(error: XlsxError) -> RenderError {
    match error {
        XlsxError::IoError(io) => RenderError::Transient(io.into()),
        other => RenderError::Invalid(other.into()),
    }
}

/// `renderEmployeeXlsxToFile(rows, file, snapshotAt, columns)`와 같은 내용의 파일을 `path`에 쓴다.
pub fn render_to_file(
    rows: &[Value],
    path: &Path,
    snapshot_at: &str,
    selected: Columns,
) -> Result<(), RenderError> {
    let created = created_at(snapshot_at)?;
    let columns = columns(selected);
    // exceljs처럼 `@`를 기본 제공 서식 49번으로 쓴다.
    let text = Format::new().set_num_format_index(49);
    let header = Format::new().set_bold();
    let header_text = Format::new().set_bold().set_num_format_index(49);

    let mut book = Workbook::new();
    book.set_properties(
        &DocProperties::new()
            .set_author(BRAND_NAME)
            .set_creation_datetime(&created),
    );
    let sheet = book
        .add_worksheet()
        .set_name(SHEET_NAME)
        .map_err(write_error)?;

    for (index, column) in columns.iter().enumerate() {
        let col = u16::try_from(index).map_err(|error| RenderError::Invalid(error.into()))?;
        let is_text = matches!(column.kind, Kind::Text | Kind::Salary);
        sheet
            .set_column_width(col, column.width)
            .map_err(write_error)?;
        if is_text {
            sheet.set_column_format(col, &text).map_err(write_error)?;
        }
        let format = if is_text { &header_text } else { &header };
        sheet
            .write_string_with_format(0, col, column.header, format)
            .map_err(write_error)?;
    }

    for (offset, row) in rows.iter().enumerate() {
        let line = u32::try_from(offset + 1).map_err(|error| RenderError::Invalid(error.into()))?;
        for (index, column) in columns.iter().enumerate() {
            let col = u16::try_from(index).map_err(|error| RenderError::Invalid(error.into()))?;
            let value = cell_value(row, column);
            if matches!(column.kind, Kind::Text | Kind::Salary) {
                sheet
                    .write_string_with_format(line, col, value, &text)
                    .map_err(write_error)?;
            } else {
                sheet.write_string(line, col, value).map_err(write_error)?;
            }
        }
    }

    book.save(path).map_err(write_error)
}
