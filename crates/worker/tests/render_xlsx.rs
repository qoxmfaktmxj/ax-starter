#![allow(clippy::unwrap_used, clippy::expect_used)]
//! XLSX 사원명부 내용 검사. 생성한 파일을 zip으로 열어 시트 XML을 직접 읽는다.
use ax_worker::render::{Columns, RenderError, xlsx};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Read;
use std::path::PathBuf;

const SNAPSHOT: &str = "2026-09-24T09:00:00.000Z";

struct Book {
    workbook: String,
    sheet: String,
    styles: String,
    core: String,
    cells: HashMap<String, Cell>,
}

#[derive(Debug, Clone)]
struct Cell {
    value: String,
    style: usize,
}

fn unescape(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn attr(tag: &str, name: &str) -> Option<String> {
    let key = format!(" {name}=\"");
    let start = tag.find(&key)? + key.len();
    let end = tag[start..].find('"')? + start;
    Some(tag[start..end].to_owned())
}

/// `<t>`(속성 포함) 사이 글자를 모두 이어 붙인다.
fn texts(fragment: &str) -> String {
    let mut out = String::new();
    let mut rest = fragment;
    while let Some(open) = rest.find("<t") {
        let after = &rest[open + 2..];
        if !(after.starts_with('>') || after.starts_with(' ')) {
            rest = after;
            continue;
        }
        let Some(gt) = after.find('>') else { break };
        let body = &after[gt + 1..];
        let Some(close) = body.find("</t>") else {
            break;
        };
        out.push_str(&unescape(&body[..close]));
        rest = &body[close + 4..];
    }
    out
}

fn read_entry(archive: &mut zip::ZipArchive<std::fs::File>, name: &str) -> String {
    let mut text = String::new();
    archive
        .by_name(name)
        .unwrap_or_else(|_| panic!("missing {name}"))
        .read_to_string(&mut text)
        .unwrap();
    text
}

fn open(path: &PathBuf) -> Book {
    let mut archive = zip::ZipArchive::new(std::fs::File::open(path).unwrap()).unwrap();
    let workbook = read_entry(&mut archive, "xl/workbook.xml");
    let sheet = read_entry(&mut archive, "xl/worksheets/sheet1.xml");
    let styles = read_entry(&mut archive, "xl/styles.xml");
    let core = read_entry(&mut archive, "docProps/core.xml");
    let shared: Vec<String> = if archive.by_name("xl/sharedStrings.xml").is_ok() {
        let xml = read_entry(&mut archive, "xl/sharedStrings.xml");
        xml.split("<si>")
            .skip(1)
            .map(|si| texts(si.split("</si>").next().unwrap()))
            .collect()
    } else {
        Vec::new()
    };

    let mut cells = HashMap::new();
    for chunk in sheet.split("<c ").skip(1) {
        let tag_end = chunk.find('>').unwrap();
        let tag = format!(" {}", &chunk[..tag_end]);
        let reference = attr(&tag, "r").unwrap();
        let style = attr(&tag, "s").map_or(0, |s| s.parse().unwrap());
        let self_closing = tag.ends_with('/');
        let value = if self_closing {
            String::new()
        } else {
            let body = &chunk[tag_end + 1..chunk.find("</c>").unwrap()];
            match attr(&tag, "t").as_deref() {
                Some("s") => {
                    let index: usize = body
                        .trim_start_matches("<v>")
                        .split("</v>")
                        .next()
                        .unwrap()
                        .parse()
                        .unwrap();
                    shared[index].clone()
                }
                Some("inlineStr") => texts(body),
                _ => unescape(
                    body.trim_start_matches("<v>")
                        .split("</v>")
                        .next()
                        .unwrap_or(""),
                ),
            }
        };
        cells.insert(reference, Cell { value, style });
    }
    Book {
        workbook,
        sheet,
        styles,
        core,
        cells,
    }
}

impl Book {
    fn value(&self, reference: &str) -> Option<&str> {
        self.cells.get(reference).map(|cell| cell.value.as_str())
    }

    /// 셀 서식의 numFmtId. `@`는 기본 제공 49번이다.
    fn num_fmt(&self, reference: &str) -> u32 {
        let style = self.cells.get(reference).map_or(0, |cell| cell.style);
        let xfs = self.styles.split("<cellXfs").nth(1).unwrap();
        let xf = xfs.split("<xf ").nth(style + 1).unwrap();
        attr(&format!(" {xf}"), "numFmtId").map_or(0, |id| id.parse().unwrap())
    }

    fn bold(&self, reference: &str) -> bool {
        let style = self.cells.get(reference).map_or(0, |cell| cell.style);
        let xfs = self.styles.split("<cellXfs").nth(1).unwrap();
        let xf = xfs.split("<xf ").nth(style + 1).unwrap();
        let font: usize = attr(&format!(" {xf}"), "fontId").map_or(0, |id| id.parse().unwrap());
        let fonts = self
            .styles
            .split("<fonts")
            .nth(1)
            .unwrap()
            .split("</fonts>")
            .next()
            .unwrap();
        fonts
            .split("<font>")
            .nth(font + 1)
            .is_some_and(|f| f.contains("<b/>"))
    }

    fn headers(&self) -> Vec<String> {
        (b'A'..=b'Z')
            .map(|col| format!("{}1", char::from(col)))
            .map_while(|reference| self.value(&reference).map(str::to_owned))
            .collect()
    }
}

fn temp_path(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("ax-render-{name}-{}.xlsx", std::process::id()))
}

fn sample() -> Vec<Value> {
    vec![
        json!({
            "id": "employee-1", "employeeNo": "E001", "name": "가상사원 <script>", "orgId": "org-1",
            "orgName": "가상조직", "position": "담당", "hireDate": "2024-01-31", "status": "ACTIVE",
            "rowVersion": 1, "email": "=1+1", "monthlySalary": "1250000.50"
        }),
        json!({
            "id": "employee-2", "employeeNo": "E002", "name": "두 번째 사원", "orgId": "org-1",
            "orgName": "+가상조직", "position": "-담당", "hireDate": "2023-12-01", "status": "LEAVE",
            "rowVersion": 1, "email": "@sample.test", "monthlySalary": null
        }),
        json!({
            "id": "employee-3", "employeeNo": "E003", "name": "세 번째 사원", "orgId": "org-1",
            "orgName": "가상조직", "position": "담당", "hireDate": "2020-02-29", "status": "RETIRED",
            "rowVersion": 2, "email": null, "monthlySalary": "9999999999999999.99"
        }),
    ]
}

#[test]
fn writes_named_sheet_with_all_columns_and_text_values() {
    let path = temp_path("full");
    xlsx::render_to_file(
        &sample(),
        &path,
        SNAPSHOT,
        Columns {
            email: true,
            salary: true,
        },
    )
    .unwrap();
    let book = open(&path);
    std::fs::remove_file(&path).unwrap();

    assert!(
        book.workbook.contains("name=\"사원명부\""),
        "{}",
        book.workbook
    );
    assert_eq!(
        book.headers(),
        [
            "사번",
            "이름",
            "조직",
            "직위",
            "입사일",
            "상태",
            "이메일",
            "월 급여"
        ]
    );
    assert!(book.bold("A1") && book.bold("H1"));

    assert_eq!(book.value("A2"), Some("E001"));
    assert_eq!(book.value("B2"), Some("가상사원 <script>"));
    assert_eq!(book.value("B3"), Some("두 번째 사원"));
    assert_eq!(book.value("E2"), Some("2024-01-31"));
    assert_eq!(book.num_fmt("E2"), 49);
    assert_eq!(book.value("F2"), Some("재직"));
    assert_eq!(book.value("F3"), Some("휴직"));
    assert_eq!(book.value("F4"), Some("퇴직"));

    // 수식 시작 문자는 작은따옴표를 붙이고 수식 셀로 쓰지 않는다.
    assert_eq!(book.value("G2"), Some("'=1+1"));
    assert_eq!(book.value("G3"), Some("'@sample.test"));
    assert_eq!(book.value("C3"), Some("'+가상조직"));
    assert_eq!(book.value("D3"), Some("'-담당"));
    assert!(!book.sheet.contains("<f>"));

    // 월 급여는 텍스트 서식 문자열이다. null은 빈 값이다.
    assert_eq!(book.value("H2"), Some("1250000.50"));
    assert_eq!(book.value("H4"), Some("9999999999999999.99"));
    assert_eq!(book.num_fmt("H2"), 49);
    assert_eq!(book.value("H3").unwrap_or(""), "");
    assert_eq!(book.value("G4").unwrap_or(""), "");
    let h2 = book.sheet.split("<c r=\"H2\"").nth(1).unwrap();
    assert!(
        h2.starts_with(" s=") && h2.split('>').next().unwrap().contains("t=\"s\""),
        "{h2}"
    );

    // 열 너비와 텍스트 열 서식.
    assert_eq!(book.sheet.matches("<col ").count(), 8, "{}", book.sheet);
    assert!(book.sheet.contains("customWidth=\"1\""));

    assert!(
        book.core.contains("<dc:creator>AX Starter</dc:creator>"),
        "{}",
        book.core
    );
    assert!(book.core.contains("2026-09-24T09:00:00Z"), "{}", book.core);
    assert!(!book.cells.contains_key("A5"));
}

#[test]
fn omits_email_and_salary_columns_when_not_allowed() {
    let path = temp_path("narrow");
    let rows: Vec<Value> = sample()
        .into_iter()
        .map(|mut row| {
            let object = row.as_object_mut().unwrap();
            object.remove("email");
            object.remove("monthlySalary");
            row
        })
        .collect();
    xlsx::render_to_file(
        &rows,
        &path,
        SNAPSHOT,
        Columns {
            email: false,
            salary: false,
        },
    )
    .unwrap();
    let book = open(&path);
    std::fs::remove_file(&path).unwrap();

    assert_eq!(
        book.headers(),
        ["사번", "이름", "조직", "직위", "입사일", "상태"]
    );
    assert!(!book.cells.contains_key("G2"));
    assert!(!book.sheet.contains("1250000.50"));
}

#[test]
fn email_only_columns_follow_field_permission_not_row_keys() {
    let path = temp_path("email");
    // 행에 월 급여 키가 남아 있어도 Columns가 거부하면 열을 만들지 않는다.
    xlsx::render_to_file(
        &sample(),
        &path,
        SNAPSHOT,
        Columns {
            email: true,
            salary: false,
        },
    )
    .unwrap();
    let book = open(&path);
    std::fs::remove_file(&path).unwrap();

    assert_eq!(
        book.headers(),
        ["사번", "이름", "조직", "직위", "입사일", "상태", "이메일"]
    );
    assert_eq!(book.value("G1"), Some("이메일"));
    assert!(!book.cells.contains_key("H1"));
    assert!(!book.sheet.contains("1250000.50"));
}

#[test]
fn missing_values_and_unknown_status_are_blank_or_raw() {
    let path = temp_path("missing");
    let rows = vec![json!({ "employeeNo": "E009", "status": "PENDING", "hireDate": null })];
    xlsx::render_to_file(
        &rows,
        &path,
        SNAPSHOT,
        Columns {
            email: true,
            salary: true,
        },
    )
    .unwrap();
    let book = open(&path);
    std::fs::remove_file(&path).unwrap();

    assert_eq!(book.value("A2"), Some("E009"));
    assert_eq!(book.value("F2"), Some("PENDING"));
    assert_eq!(book.value("B2").unwrap_or(""), "");
    assert_eq!(book.value("E2").unwrap_or(""), "");
}

#[test]
fn empty_rows_write_header_only() {
    let path = temp_path("empty");
    xlsx::render_to_file(
        &[],
        &path,
        SNAPSHOT,
        Columns {
            email: false,
            salary: true,
        },
    )
    .unwrap();
    let book = open(&path);
    std::fs::remove_file(&path).unwrap();
    assert_eq!(
        book.headers(),
        ["사번", "이름", "조직", "직위", "입사일", "상태", "월 급여"]
    );
    assert!(!book.cells.contains_key("A2"));
}

#[test]
fn rejects_invalid_snapshot() {
    let path = temp_path("invalid");
    let error = xlsx::render_to_file(
        &sample(),
        &path,
        "not-a-time",
        Columns {
            email: false,
            salary: false,
        },
    )
    .unwrap_err();
    assert!(matches!(error, RenderError::Invalid(_)), "{error}");
    assert!(!path.exists());
}
