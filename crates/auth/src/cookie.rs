//! Better Auth 서명 쿠키(better-call 1.4.0 `crypto.mjs`, `context.mjs` `getSignedCookie`).
//!
//! 값은 `encodeURIComponent(value + "." + base64(HMAC-SHA256(secret, value)))`이다.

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
