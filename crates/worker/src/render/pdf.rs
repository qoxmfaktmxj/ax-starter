//! PDF 사원명부(`renderPdf`). render.ts와 같은 HTML을 만들고 Chromium headless 인쇄로 PDF를 만든다.
//! Playwright의 꼬리말(`쪽 / 전체 쪽`)은 CLI 인쇄에서 지정할 수 없어 CSS `@page` 여백 상자로 같은 위치에 넣는다.
use super::RenderError;
use super::xlsx::status_label;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

const MAX_PDF_ROWS: usize = 100;
const PDF_ROWS_PER_PAGE: usize = 10;
const MAX_PDF_PAGES: usize = 10;
const PDF_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_CHROMIUM: &str = "chromium";
const DEFAULT_FONT: &str = "apps/web/public/fonts/PretendardVariable.woff2";

/// TS `escapeHtml`.
fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

/// JSON 값을 표시 문자열로 바꾼다. 없거나 null이면 빈 문자열이다(TS `reportValue`).
fn text(row: &Value, key: &str) -> String {
    match row.get(key) {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(value)) => value.clone(),
        Some(other) => other.to_string(),
    }
}

/// TS `Object.hasOwn(row, key)`. 값이 null이어도 키가 있으면 참이다.
fn has_key(rows: &[Value], key: &str) -> bool {
    rows.iter().any(|row| {
        row.as_object()
            .is_some_and(|object| object.contains_key(key))
    })
}

fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for (index, shift) in [18u32, 12, 6, 0].into_iter().enumerate() {
            if index <= chunk.len() {
                out.push(char::from(TABLE[((n >> shift) & 63) as usize]));
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// TS `renderPdfHtml(data, fontBase64)`와 같은 HTML. 꼬리말만 `@page` 여백 상자로 옮겼다.
pub fn html(rows: &[Value], snapshot_at: &str, font_base64: &str) -> String {
    let include_email = has_key(rows, "email");
    let include_salary = has_key(rows, "monthlySalary");
    let widths: &[u32] = if include_email && include_salary {
        &[8, 9, 18, 7, 11, 7, 19, 21]
    } else if include_email || include_salary {
        &[9, 12, 24, 8, 12, 8, 27]
    } else {
        &[12, 16, 30, 10, 17, 15]
    };
    let colgroup = format!(
        "<colgroup>{}</colgroup>",
        widths
            .iter()
            .map(|width| format!("<col style=\"width:{width}%\">"))
            .collect::<String>()
    );

    let table_rows = |page: &[Value]| -> String {
        page.iter()
            .map(|row| {
                let email = if include_email {
                    format!(
                        "<td class=\"email\">{}</td>",
                        escape_html(&text(row, "email"))
                    )
                } else {
                    String::new()
                };
                let salary = if include_salary {
                    format!(
                        "<td class=\"salary\">{}</td>",
                        escape_html(&text(row, "monthlySalary"))
                    )
                } else {
                    String::new()
                };
                format!(
                    "<tr>
          <td>{}</td>
          <td>{}</td>
          <td>{}</td>
          <td>{}</td>
          <td>{}</td>
          <td>{}</td>
          {email}
          {salary}
        </tr>",
                    escape_html(&text(row, "employeeNo")),
                    escape_html(&text(row, "name")),
                    escape_html(&text(row, "orgName")),
                    escape_html(&text(row, "position")),
                    escape_html(&text(row, "hireDate")),
                    escape_html(&status_label(row.get("status"))),
                )
            })
            .collect()
    };

    let pages: Vec<&[Value]> = rows.chunks(PDF_ROWS_PER_PAGE).collect();
    let last = pages.len().saturating_sub(1);
    let page_markup: String = pages
        .iter()
        .enumerate()
        .map(|(index, page)| {
            let class = if index == last { "page lastPage" } else { "page" };
            let header = if index == 0 {
                format!(
                    "<header><h1>사원명부</h1><p>기준 시각 {}</p></header>",
                    escape_html(snapshot_at)
                )
            } else {
                String::new()
            };
            format!(
                "<section class=\"{class}\">
        {header}
        <table>
          {colgroup}
          <thead><tr><th>사번</th><th>이름</th><th>조직</th><th>직위</th><th>입사일</th><th>상태</th>{}{}</tr></thead>
          <tbody>{}</tbody>
        </table>
      </section>",
                if include_email { "<th>이메일</th>" } else { "" },
                if include_salary { "<th>월 급여</th>" } else { "" },
                table_rows(page),
            )
        })
        .collect();

    format!(
        r#"<!doctype html>
  <html lang="ko"><head><meta charset="utf-8"><style>
    @font-face {{ font-family: "Pretendard Variable"; src: url(data:font/woff2;base64,{font_base64}) format("woff2"); font-weight: 100 900; }}
    @page {{ size: A4 landscape; margin: 12mm 14mm 14mm; @bottom-right {{ content: counter(page) " / " counter(pages); font: 8pt sans-serif; color: #64748b; }} }}
    * {{ box-sizing: border-box; }}
    body {{ margin: 0; color: #111318; font: 10pt/1.4 "Pretendard Variable", Pretendard, "Malgun Gothic", sans-serif; }}
    .page {{ width: 100%; break-after: page; }}
    .page.lastPage {{ break-after: auto; }}
    header {{ height: 16mm; display: flex; align-items: baseline; justify-content: space-between; }}
    h1 {{ margin: 0; font-size: 18pt; }}
    header p {{ margin: 0; color: #475569; font-size: 9pt; }}
    table {{ width: 100%; border-collapse: collapse; table-layout: fixed; }}
    thead {{ display: table-header-group; }}
    th, td {{ min-height: 10mm; padding: 2mm 2.5mm; border: 1px solid #cbd5e1; text-align: left; overflow-wrap: anywhere; vertical-align: top; }}
    th {{ background: #eef3fa; color: #475569; font-size: 9pt; font-weight: 600; }}
    tr {{ break-inside: avoid; }}
    .email {{ font-size: 8pt; }}
    .salary {{ text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; font-size: 9pt; }}
  </style></head><body>{page_markup}</body></html>"#
    )
}

/// `file://` URL. 공백과 ASCII 밖 문자, URL 구분 문자는 퍼센트 인코딩한다.
fn file_url(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let mut url = String::from(if raw.starts_with('/') {
        "file://"
    } else {
        "file:///"
    });
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b':' | b'-' | b'_' | b'.' | b'~' => {
                url.push(char::from(byte));
            }
            other => url.push_str(&format!("%{other:02X}")),
        }
    }
    url
}

/// PDF 안의 쪽 객체(`/Type /Page`) 수. `pdfinfo` 쪽 수 검사를 대신한다.
pub fn page_count(pdf: &[u8]) -> usize {
    let needle = b"/Type";
    let mut count = 0;
    let mut index = 0;
    while let Some(found) = pdf[index..]
        .windows(needle.len())
        .position(|window| window == needle)
    {
        let mut cursor = index + found + needle.len();
        while pdf.get(cursor).is_some_and(u8::is_ascii_whitespace) {
            cursor += 1;
        }
        // `/Pages`, `/PageLabel`처럼 이어지는 이름은 쪽 객체가 아니다.
        let name_continues = pdf.get(cursor + 5).is_some_and(u8::is_ascii_alphanumeric);
        if pdf[cursor..].starts_with(b"/Page") && !name_continues {
            count += 1;
        }
        index = cursor;
    }
    count
}

struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn font_path() -> PathBuf {
    std::env::var_os("AX_REPORT_FONT")
        .filter(|value| !value.is_empty())
        .map_or_else(|| PathBuf::from(DEFAULT_FONT), PathBuf::from)
}

fn chromium_path() -> String {
    std::env::var("AX_CHROMIUM")
        .ok()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_CHROMIUM.to_owned())
}

/// `reportRenderer.render({id:"employee-list",version:1}, {rows, snapshotAt}, "pdf")`와 같은 PDF.
pub async fn render(rows: &[Value], snapshot_at: &str) -> Result<Vec<u8>, RenderError> {
    if rows.len() > MAX_PDF_ROWS {
        return Err(RenderError::Invalid(anyhow::anyhow!(
            "PDF supports at most {MAX_PDF_ROWS} rows"
        )));
    }
    let font = font_path();
    let font_bytes = tokio::fs::read(&font).await.map_err(|error| {
        RenderError::Invalid(anyhow::anyhow!(
            "cannot read report font {}: {error}",
            font.display()
        ))
    })?;

    let dir = TempDir(std::env::temp_dir().join(format!("ax-pdf-{}", uuid::Uuid::new_v4())));
    tokio::fs::create_dir_all(dir.0.join("profile"))
        .await
        .map_err(|error| RenderError::Transient(error.into()))?;
    let html_path = dir.0.join("report.html");
    let pdf_path = dir.0.join("report.pdf");
    tokio::fs::write(&html_path, html(rows, snapshot_at, &base64(&font_bytes)))
        .await
        .map_err(|error| RenderError::Transient(error.into()))?;

    let mut child = Command::new(chromium_path())
        .arg("--headless=new")
        .arg("--no-sandbox")
        .arg("--disable-gpu")
        .arg("--disable-dev-shm-usage")
        .arg("--disable-extensions")
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--hide-scrollbars")
        .arg(format!(
            "--user-data-dir={}",
            dir.0.join("profile").display()
        ))
        .arg("--no-pdf-header-footer")
        .arg(format!("--print-to-pdf={}", pdf_path.display()))
        .arg(file_url(&html_path))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| {
            RenderError::Transient(anyhow::anyhow!("cannot start Chromium: {error}"))
        })?;

    let stderr = child.stderr.take();
    let stderr_task = tokio::spawn(async move {
        let mut buffer = Vec::new();
        if let Some(mut pipe) = stderr {
            let _ = tokio::io::AsyncReadExt::read_to_end(&mut pipe, &mut buffer).await;
        }
        buffer
    });

    let status = match tokio::time::timeout(PDF_TIMEOUT, child.wait()).await {
        Ok(status) => status.map_err(|error| RenderError::Transient(error.into()))?,
        Err(_) => {
            let _ = child.kill().await;
            stderr_task.abort();
            return Err(RenderError::Timeout);
        }
    };
    let stderr = stderr_task.await.unwrap_or_default();
    if !status.success() {
        let tail = String::from_utf8_lossy(&stderr);
        let tail: String = tail
            .chars()
            .rev()
            .take(2000)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        return Err(RenderError::Transient(anyhow::anyhow!(
            "Chromium exited with {status}: {tail}"
        )));
    }

    let output = tokio::fs::read(&pdf_path).await.map_err(|error| {
        RenderError::Transient(anyhow::anyhow!("Chromium did not write a PDF: {error}"))
    })?;
    if !output.starts_with(b"%PDF-") {
        return Err(RenderError::Transient(anyhow::anyhow!(
            "Chromium output is not a PDF"
        )));
    }
    let pages = page_count(&output);
    if pages == 0 || pages > MAX_PDF_PAGES {
        return Err(RenderError::Invalid(anyhow::anyhow!(
            "PDF exceeds {MAX_PDF_PAGES} pages or has no page ({pages})"
        )));
    }
    Ok(output)
}
