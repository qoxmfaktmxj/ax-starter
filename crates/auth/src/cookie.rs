//! Better Auth 서명 쿠키(better-call 1.4.0 `crypto.mjs`, `context.mjs` `getSignedCookie`).
//!
//! 값은 `encodeURIComponent(value + "." + base64(HMAC-SHA256(secret, value)))`이다.

use std::{collections::HashMap, fmt};

use base64::Engine as _;
use base64::alphabet::STANDARD;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use hmac::{Hmac, Mac};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use sha2::Sha256;

/// Set-Cookie 속성. Better Auth `createCookieGetter`의 기본값은 HttpOnly, SameSite=Lax, Path=/이다.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attrs {
    /// 없으면 Max-Age를 생략한다(브라우저 세션 쿠키).
    pub max_age: Option<i64>,
    pub http_only: bool,
    pub same_site_lax: bool,
    pub path: &'static str,
    pub secure: bool,
}

impl Attrs {
    /// Better Auth `createCookieGetter` 기본 속성(HttpOnly, SameSite=Lax, Path=/).
    pub fn better_auth(max_age: Option<i64>, secure: bool) -> Self {
        Self {
            max_age,
            http_only: true,
            same_site_lax: true,
            path: "/",
            secure,
        }
    }
}

/// Set-Cookie 헤더 한 줄. `value`는 이미 인코딩된 값이다(서명 쿠키는 [`sign`] 결과).
/// 세션 토큰이 로그에 남지 않도록 `Debug`를 구현하지 않는다.
#[derive(Clone, PartialEq, Eq)]
pub struct SetCookie {
    pub name: String,
    pub value: String,
    pub attrs: Attrs,
}

/// better-call 1.4.0 `cookies.mjs` `_serialize`와 같은 순서로 쓴다:
/// Max-Age, Path, HttpOnly, Secure, SameSite. `__Secure-` 이름은 Secure를 붙인다.
impl fmt::Display for SetCookie {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}={}", self.name, self.value)?;
        if let Some(max_age) = self.attrs.max_age.filter(|age| *age >= 0) {
            write!(f, "; Max-Age={max_age}")?;
        }
        if !self.attrs.path.is_empty() {
            write!(f, "; Path={}", self.attrs.path)?;
        }
        if self.attrs.http_only {
            f.write_str("; HttpOnly")?;
        }
        if self.attrs.secure || self.name.starts_with("__Secure-") {
            f.write_str("; Secure")?;
        }
        if self.attrs.same_site_lax {
            f.write_str("; SameSite=Lax")?;
        }
        Ok(())
    }
}

/// Better Auth 쿠키 이름(`better-auth.<base>`). HTTPS 공개 주소면 `__Secure-` 접두사를 붙인다.
pub fn name(base: &str, secure: bool) -> String {
    let prefix = if secure { "__Secure-" } else { "" };
    format!("{prefix}better-auth.{base}")
}

/// Cookie 헤더를 better-call `parseCookies`처럼 나눈다. 이름과 값의 앞뒤 공백을 지우고,
/// 큰따옴표로 시작하는 값은 앞뒤 한 글자씩 떼며, 같은 이름은 처음 값을 쓴다.
/// `tryDecode`는 하지 않는다. 값은 [`verify`]가 한 번만 디코딩한다.
pub fn parse_header(header: &str) -> HashMap<String, String> {
    parse_ordered(header).into_iter().collect()
}

/// [`parse_header`]와 같은 규칙으로 나누되 Cookie 헤더에 처음 나온 순서를 지킨다(JS `Map` 순서).
pub fn parse_ordered(header: &str) -> Vec<(String, String)> {
    let mut cookies: Vec<(String, String)> = Vec::new();
    let mut index = 0;
    while index < header.len() {
        let Some(eq) = header[index..].find('=').map(|at| at + index) else {
            break;
        };
        let end = match header[index..].find(';').map(|at| at + index) {
            None => header.len(),
            Some(end) if end < eq => {
                index = header[..eq].rfind(';').map_or(0, |at| at + 1);
                continue;
            }
            Some(end) => end,
        };
        let key = header[index..eq].trim();
        if !cookies.iter().any(|(name, _)| name == key) {
            let mut value = header[eq + 1..end].trim();
            if let Some(quoted) = value.strip_prefix('"') {
                let mut chars = quoted.chars();
                chars.next_back();
                value = chars.as_str();
            }
            cookies.push((key.to_owned(), value.to_owned()));
        }
        index = end + 1;
    }
    cookies
}

/// 세션 쿠키 이름. HTTPS 공개 주소면 `__Secure-` 접두사를 붙인다.
pub fn session_name(secure: bool) -> &'static str {
    if secure {
        "__Secure-better-auth.session_token"
    } else {
        "better-auth.session_token"
    }
}

/// `encodeURIComponent`가 그대로 두는 문자: 영숫자와 `- _ . ! ~ * ' ( )`.
const URI_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// 서명 길이: 32바이트 HMAC의 패딩 포함 base64.
const SIGNATURE_LEN: usize = 44;

/// atob와 같이 마지막 문자의 남는 비트를 무시하고 base64를 푼다.
const ATOB: GeneralPurpose = GeneralPurpose::new(
    &STANDARD,
    GeneralPurposeConfig::new()
        .with_decode_allow_trailing_bits(true)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

fn mac(secret: &str, value: &str) -> Hmac<Sha256> {
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()) else {
        unreachable!("HMAC은 모든 길이의 키를 받는다")
    };
    mac.update(value.as_bytes());
    mac
}

/// 값을 서명해 Set-Cookie에 넣을 쿠키 값(URL 인코딩된 상태)을 만든다.
pub fn sign(value: &str, secret: &str) -> String {
    let signature = base64::engine::general_purpose::STANDARD
        .encode(mac(secret, value).finalize().into_bytes());
    utf8_percent_encode(&format!("{value}.{signature}"), URI_COMPONENT).to_string()
}

/// Cookie 헤더에서 찾은 쿠키 값(URL 디코딩 전)을 검증해 서명 전 값을 돌려준다.
///
/// `secrets`는 설정된 secret 목록이고 첫 번째가 현재 secret이다. Better Auth 1.7.7은 서명 쿠키를
/// 현재 secret(`ctx.context.secret`) 하나로만 검증하므로 나머지 secret은 쓰지 않는다.
pub fn verify(raw: &str, secrets: &[String]) -> Option<String> {
    let secret = secrets.first()?;
    let value = try_decode(raw);
    let dot = value.rfind('.')?;
    if dot < 1 {
        return None;
    }
    let (signed, signature) = (&value[..dot], &value[dot + 1..]);
    if signature.len() != SIGNATURE_LEN || !signature.ends_with('=') {
        return None;
    }
    let signature = ATOB.decode(signature).ok()?;
    // verify_slice는 상수 시간으로 비교한다.
    mac(secret, signed).verify_slice(&signature).ok()?;
    Some(signed.to_owned())
}

/// better-call `tryDecode`: `%`가 있으면 `decodeURIComponent`, 실패하면 원문을 쓴다.
fn try_decode(raw: &str) -> String {
    if !raw.contains('%') {
        return raw.to_owned();
    }
    // decodeURIComponent는 `%` 뒤에 16진수 두 자리가 없으면 실패한다.
    let bytes = raw.as_bytes();
    let well_formed = bytes.iter().enumerate().all(|(i, &b)| {
        b != b'%'
            || (bytes.get(i + 1).is_some_and(u8::is_ascii_hexdigit)
                && bytes.get(i + 2).is_some_and(u8::is_ascii_hexdigit))
    });
    if !well_formed {
        return raw.to_owned();
    }
    percent_decode_str(raw)
        .decode_utf8()
        .map_or_else(|_| raw.to_owned(), |decoded| decoded.into_owned())
}
