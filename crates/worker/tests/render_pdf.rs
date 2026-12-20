#![allow(clippy::unwrap_used, clippy::expect_used)]
//! PDF 사원명부 검사. HTML과 행 제한은 항상 검사한다.
//! 실제 인쇄는 `AX_CHROMIUM`이 있는 실행 파일을 가리키고 `AX_REPORT_FONT`(없으면 현재 디렉터리 기준 기본 경로)
//! 글꼴을 읽을 수 있을 때만 검사하고, 아니면 안내를 출력하고 건너뛴다.
use ax_worker::render::{RenderError, pdf};
use serde_json::{Value, json};
use std::path::PathBuf;

const SNAPSHOT: &str = "2026-09-24T09:00:00.000Z";

fn rows(count: usize, email: bool, salary: bool) -> Vec<Value> {
    (1..=count)
        .map(|index| {
            let mut row = json!({
                "id": format!("employee-{index}"),
                "employeeNo": format!("E{index:03}"),
                "name": format!("가상사원{index:02}"),
                "orgId": "org-1",
                "orgName": "가상조직",
                "position": "담당",
                "hireDate": "2024-01-31",
                "status": if index % 2 == 0 { "LEAVE" } else { "ACTIVE" },
                "rowVersion": 1,
            });
            let object = row.as_object_mut().unwrap();
            if email {
                object.insert(
                    "email".into(),
                    json!(format!("employee{index:02}@example.test")),
                );
            }
            if salary {
                object.insert(
                    "monthlySalary".into(),
                    if index == 2 {
                        Value::Null
                    } else {
                        json!("9999999999999999.99")
                    },
                );
            }
            row
        })
        .collect()
}

#[test]
fn html_escapes_values_and_pages_by_ten_rows() {
    let mut data = rows(21, true, true);
    data[0]["name"] = json!("가상사원 <script>&\"'");
    let html = pdf::html(&data, SNAPSHOT, "Rk9OVA==");

    assert!(html.contains("<td>가상사원 &lt;script&gt;&amp;&quot;&#39;</td>"));
    assert!(!html.contains("<script>"));
    assert!(
        html.contains(
            "<header><h1>사원명부</h1><p>기준 시각 2026-09-24T09:00:00.000Z</p></header>"
        )
    );
    assert_eq!(html.matches("<section class=\"page").count(), 3);
    assert_eq!(html.matches("<section class=\"page lastPage\">").count(), 1);
    assert_eq!(html.matches("<header>").count(), 1);
    assert_eq!(html.matches("<th>월 급여</th>").count(), 3);
    assert_eq!(html.matches("<th>이메일</th>").count(), 3);
    assert!(html.contains("<col style=\"width:21%\">"));
    assert!(html.contains("<td class=\"salary\"></td>"));
    assert!(html.contains("<td>휴직</td>") && html.contains("<td>재직</td>"));
    assert!(html.contains("url(data:font/woff2;base64,Rk9OVA==)"));
    assert!(html.contains(
        "font: 10pt/1.4 \"Pretendard Variable\", Pretendard, \"Malgun Gothic\", sans-serif;"
    ));
    assert!(html.contains("size: A4 landscape; margin: 12mm 14mm 14mm;"));
}

#[test]
fn html_omits_columns_without_keys() {
    let html = pdf::html(&rows(3, false, false), SNAPSHOT, "");
    assert!(!html.contains("월 급여"));
    assert!(!html.contains("이메일"));
    assert!(html.contains("<col style=\"width:30%\">"));

    let salary_only = pdf::html(&rows(3, false, true), SNAPSHOT, "");
    assert!(salary_only.contains("<th>월 급여</th>"));
    assert!(!salary_only.contains("<th>이메일</th>"));
    assert!(salary_only.contains("<col style=\"width:27%\">"));
}

#[test]
fn page_count_reads_page_objects() {
    let fake = b"%PDF-1.4\n1 0 obj <</Type /Pages /Count 2>>\n2 0 obj <</Type /Page>>\n3 0 obj <</Type/Page /Parent 1 0 R>>\n4 0 obj <</Type /PageLabel>>\n5 0 obj <</Type\n/Page>>";
    assert_eq!(pdf::page_count(fake), 3);
}

#[tokio::test]
async fn rejects_more_than_one_hundred_rows() {
    let error = pdf::render(&rows(101, false, false), SNAPSHOT)
        .await
        .unwrap_err();
    assert!(matches!(error, RenderError::Invalid(_)), "{error}");
}

fn chromium() -> Option<PathBuf> {
    let path = PathBuf::from(std::env::var_os("AX_CHROMIUM")?);
    path.is_file().then_some(path)
}

fn font_readable() -> bool {
    std::env::var_os("AX_REPORT_FONT")
        .map_or_else(
            || PathBuf::from("apps/web/public/fonts/PretendardVariable.woff2"),
            PathBuf::from,
        )
        .is_file()
}

#[tokio::test]
async fn renders_real_pdf_with_chromium() {
    let Some(binary) = chromium() else {
        println!("skip: AX_CHROMIUM가 실행 파일을 가리키지 않아 실제 PDF 인쇄를 건너뜀");
        return;
    };
    if !font_readable() {
        println!("skip: AX_REPORT_FONT 글꼴을 읽을 수 없어 실제 PDF 인쇄를 건너뜀");
        return;
    }
    println!("chromium: {}", binary.display());

    let bytes = pdf::render(&rows(24, true, true), SNAPSHOT).await.unwrap();
    assert!(bytes.starts_with(b"%PDF-"));
    assert_eq!(pdf::page_count(&bytes), 3);
    let text = String::from_utf8_lossy(&bytes);
    assert!(
        text.contains("/MediaBox [0 0 841.") || text.contains("/MediaBox [0 0 842"),
        "A4 landscape MediaBox"
    );

    let manager = pdf::render(&rows(12, true, false), SNAPSHOT).await.unwrap();
    assert_eq!(pdf::page_count(&manager), 2);

    let Ok(dir) = std::env::var("AX_RENDER_PDF_OUT") else {
        return;
    };
    std::fs::write(PathBuf::from(&dir).join("render-admin.pdf"), &bytes).unwrap();
    std::fs::write(PathBuf::from(&dir).join("render-manager.pdf"), &manager).unwrap();
}
