use crate::api::Session;
use std::{mem, ptr, slice};
use windows_sys::Win32::{
    Foundation::{ERROR_CANCELLED, ERROR_NOT_FOUND, GetLastError},
    Security::Credentials::*,
};
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}
#[derive(Clone, Copy)]
pub enum Store {
    Approvals,
    Workspace,
}
impl Store {
    fn target(self) -> Vec<u16> {
        let scope = if std::env::var("AX_APPROVALS_PROFILE").as_deref() == Ok("benchmark") {
            "benchmark/"
        } else {
            ""
        };
        let origin = crate::api::local_origin();
        let app = match self {
            Self::Approvals => "ApprovalDesktop",
            Self::Workspace => "Workspace",
        };
        wide(&format!(
            "AXStarter/{app}/{scope}{}",
            origin.trim_start_matches("http://")
        ))
    }
    pub fn read(self) -> Result<Option<Session>, String> {
        let mut entry = ptr::null_mut();
        // CredReadW allocates the credential, which belongs to the current Windows user.
        unsafe {
            if CredReadW(self.target().as_ptr(), CRED_TYPE_GENERIC, 0, &mut entry) == 0 {
                return if GetLastError() == ERROR_NOT_FOUND {
                    Ok(None)
                } else {
                    Err("Windows 세션 저장소를 열 수 없습니다.".into())
                };
            }
            let result = if (*entry).CredentialBlob.is_null() {
                None
            } else {
                let bytes = slice::from_raw_parts(
                    (*entry).CredentialBlob,
                    (*entry).CredentialBlobSize as usize,
                );
                serde_json::from_slice(bytes).ok()
            };
            CredFree(entry.cast());
            Ok(result)
        }
    }
    pub fn save(self, s: &Session) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(s).map_err(|_| "세션을 저장하지 못했습니다.")?;
        let mut key = self.target();
        let mut user = wide(&s.username);
        let mut entry: CREDENTIALW = unsafe { mem::zeroed() };
        entry.Type = CRED_TYPE_GENERIC;
        entry.TargetName = key.as_mut_ptr();
        entry.UserName = user.as_mut_ptr();
        entry.Persist = CRED_PERSIST_LOCAL_MACHINE;
        entry.CredentialBlob = bytes.as_mut_ptr();
        entry.CredentialBlobSize = bytes.len() as u32;
        if unsafe { CredWriteW(&entry, 0) } == 0 {
            Err("Windows 세션 저장에 실패했습니다.".into())
        } else {
            Ok(())
        }
    }
    pub fn clear(self) -> Result<(), String> {
        unsafe {
            if CredDeleteW(self.target().as_ptr(), CRED_TYPE_GENERIC, 0) != 0
                || GetLastError() == ERROR_NOT_FOUND
            {
                Ok(())
            } else {
                Err("저장된 세션을 삭제하지 못했습니다.".into())
            }
        }
    }
    pub fn prompt(self) -> Result<Option<(String, String)>, String> {
        let caption = wide(match self {
            Self::Workspace => "ISU 그룹웨어 로그인",
            Self::Approvals => "ISU 내 결재함 로그인",
        });
        let msg = wide(
            "로컬 그룹웨어 계정으로 로그인하세요. 이 앱의 세션은 Windows 자격 증명 관리자에 보관됩니다.",
        );
        let mut info: CREDUI_INFOW = unsafe { mem::zeroed() };
        info.cbSize = mem::size_of_val(&info) as u32;
        info.pszCaptionText = caption.as_ptr();
        info.pszMessageText = msg.as_ptr();
        let mut user = [0u16; 514];
        let mut pass = [0u16; 256];
        let mut save_flag = 0;
        let code = unsafe {
            CredUIPromptForCredentialsW(
                &info,
                self.target().as_ptr(),
                ptr::null(),
                0,
                user.as_mut_ptr(),
                user.len() as u32,
                pass.as_mut_ptr(),
                pass.len() as u32,
                &mut save_flag,
                CREDUI_FLAGS_GENERIC_CREDENTIALS
                    | CREDUI_FLAGS_ALWAYS_SHOW_UI
                    | CREDUI_FLAGS_DO_NOT_PERSIST,
            )
        };
        let decode = |buf: &[u16]| {
            String::from_utf16_lossy(&buf[..buf.iter().position(|&c| c == 0).unwrap_or(buf.len())])
        };
        let result = match code {
            0 => Ok(Some((decode(&user), decode(&pass)))),
            ERROR_CANCELLED => Ok(None),
            _ => Err("로그인 창을 열 수 없습니다.".into()),
        };
        pass.fill(0);
        result
    }
}
