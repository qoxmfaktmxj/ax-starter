use super::*;
use crate::api::Failure;
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

fn local_failure(_: std::io::Error) -> Failure {
    Failure::Other("파일을 읽거나 저장하지 못했습니다.".into())
}
pub(super) fn multipart(path: &Path) -> Result<(Vec<u8>, String), Failure> {
    let file = fs::File::open(path).map_err(local_failure)?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("attachment");
    let mime = if name.to_lowercase().ends_with(".png") {
        "image/png"
    } else if name.to_lowercase().ends_with(".pdf") {
        "application/pdf"
    } else {
        return Err(Failure::Other("PNG 또는 PDF 파일을 선택하세요.".into()));
    };
    let mut bytes = vec![];
    file.take(5 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(local_failure)?;
    if bytes.is_empty() || bytes.len() > 5 * 1024 * 1024 {
        return Err(Failure::Other(
            "파일 크기는 1바이트에서 5MiB까지 지원합니다.".into(),
        ));
    }
    let boundary = format!("ax-{}", Uuid::new_v4());
    let name: String = name
        .chars()
        .filter(|c| !c.is_control() && *c != '"' && *c != '\\')
        .collect();
    let mut body=format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: {mime}\r\n\r\n").into_bytes();
    body.extend(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    Ok((body, format!("multipart/form-data; boundary={boundary}")))
}

fn write_download(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let folder = path
        .parent()
        .ok_or_else(|| std::io::Error::other("Invalid destination"))?;
    let temp = folder.join(format!(".ax-{}.tmp", Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temp)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.flush()?;
        drop(file);
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}
impl Employees {
    pub(super) fn upload(&mut self, cx: &mut Context<Self>) {
        if self.busy || !self.client.can("file.upload") {
            return;
        }
        let Some(row) = &self.detail else { return };
        let url = format!("/api/employees/{}/files", strv(row, "id"));
        let receiver = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: false,
            prompt: Some(text(cx, "첨부할 PNG 또는 PDF", "Select a PNG or PDF").into()),
        });
        self.busy = true;
        cx.spawn(async move |weak, cx| {
            let selected = receiver.await;
            let _ = weak.update(cx, move |this, cx| {
                this.busy = false;
                match selected {
                    Ok(Ok(Some(paths))) if !paths.is_empty() => {
                        let path = paths.into_iter().next().unwrap();
                        let api = this.client.clone();
                        this.busy = true;
                        run(
                            cx,
                            move || {
                                let (body, mime) = multipart(&path)?;
                                api.upload::<Value>(&url, body, &mime)
                            },
                            |x, res, cx| {
                                x.busy = false;
                                match res {
                                    Ok(v) => {
                                        x.notice = if strv(&v, "state") == "AVAILABLE" {
                                            text(cx, "첨부가 등록됐습니다.", "Attachment uploaded.")
                                        } else {
                                            text(
                                                cx,
                                                "검사 대기 상태로 격리했습니다.",
                                                "Attachment quarantined pending inspection.",
                                            )
                                        };
                                        if x.client.can("file.download") {
                                            x.files(cx)
                                        }
                                    }
                                    Err(e) => x.notice = e.to_string(),
                                }
                                cx.notify()
                            },
                        )
                    }
                    Ok(Ok(_)) => {}
                    _ => {
                        this.notice = text(
                            cx,
                            "파일 선택창을 열 수 없습니다.",
                            "The file picker could not open.",
                        )
                    }
                }
                cx.notify()
            });
        })
        .detach();
    }
    pub(super) fn download(&mut self, url: String, name: String, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let home = std::env::var_os("USERPROFILE")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."));
        let safe_name = name
            .chars()
            .filter(|c| !c.is_control() && !r#"\/:*?"<>|"#.contains(*c))
            .collect::<String>();
        let receiver = cx.prompt_for_new_path(&home, Some(&safe_name));
        self.busy = true;
        cx.spawn(async move |weak, cx| {
            let selected = receiver.await;
            let _ = weak.update(cx, move |this, cx| {
                this.busy = false;
                match selected {
                    Ok(Ok(Some(path))) => {
                        this.busy = true;
                        let api = this.client.clone();
                        run(
                            cx,
                            move || {
                                let bytes = api.bytes(&url)?;
                                write_download(&path, &bytes).map_err(local_failure)
                            },
                            |x, res, cx| {
                                x.busy = false;
                                x.notice = match res {
                                    Ok(()) => text(
                                        cx,
                                        "선택한 위치에 저장했습니다.",
                                        "Saved to the selected location.",
                                    ),
                                    Err(e) => e.to_string(),
                                };
                                cx.notify()
                            },
                        )
                    }
                    Ok(Ok(None)) => {}
                    _ => {
                        this.notice = text(
                            cx,
                            "저장 위치를 선택하지 못했습니다.",
                            "Could not open the save dialog.",
                        )
                    }
                }
                cx.notify()
            });
        })
        .detach()
    }
    pub(super) fn remove_file(&mut self, id: &str, cx: &mut Context<Self>) {
        self.busy = true;
        let url = format!("/api/files/{id}");
        let api = self.client.clone();
        run(
            cx,
            move || api.delete::<Value>(&url),
            |x, res, cx| {
                x.busy = false;
                x.confirm = None;
                match res {
                    Ok(_) => {
                        x.notice = text(
                            cx,
                            "첨부 삭제를 접수했습니다.",
                            "Attachment deletion requested.",
                        );
                        x.files(cx)
                    }
                    Err(e) => x.notice = e.to_string(),
                }
                cx.notify()
            },
        )
    }
}
