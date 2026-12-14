//! Better Auth 비밀번호 해시(`@better-auth/utils` 0.4.2 `password.node.mjs`).
//!
//! scrypt N=16384, r=16, p=1, dkLen=64. 저장 형식은 `salt:key`(소문자 hex)이고 salt 입력은
//! hex 문자열의 UTF-8 바이트다. 비밀번호는 NFKC로 정규화한다. 최대 길이(128자)는 호출하는
//! 엔드포인트가 검사한다. scrypt는 CPU를 오래 쓰므로 비동기 코드에서는 blocking 스레드에서 부른다.

use rand::RngCore as _;
use subtle::ConstantTimeEq as _;
use unicode_normalization::UnicodeNormalization as _;

const LOG_N: u8 = 14;
const R: u32 = 16;
const P: u32 = 1;
const KEY_LEN: usize = 64;
const SALT_LEN: usize = 16;

fn derive(password: &str, salt: &str) -> [u8; KEY_LEN] {
    let password: String = password.nfkc().collect();
    let Ok(params) = scrypt::Params::new(LOG_N, R, P, KEY_LEN) else {
        unreachable!("고정 scrypt 매개변수는 유효하다")
    };
    let mut key = [0u8; KEY_LEN];
    if scrypt::scrypt(password.as_bytes(), salt.as_bytes(), &params, &mut key).is_err() {
        unreachable!("출력 길이 64는 유효하다")
    }
    key
}

/// 새 salt로 비밀번호를 해시해 `salt:key`를 돌려준다.
pub fn hash(password: &str) -> String {
    let mut salt = [0u8; SALT_LEN];
    rand::rng().fill_bytes(&mut salt);
    let salt = hex::encode(salt);
    let key = hex::encode(derive(password, &salt));
    format!("{salt}:{key}")
}

/// 저장된 `salt:key`와 비밀번호가 맞는지 확인한다. 형식이 틀리면 false다.
pub fn verify(password: &str, stored: &str) -> bool {
    // TS `hash.split(":")`의 앞 두 조각만 쓴다.
    let mut parts = stored.split(':');
    let (Some(salt), Some(key)) = (parts.next(), parts.next()) else {
        return false;
    };
    if salt.is_empty() || key.is_empty() {
        return false;
    }
    let derived = hex::encode(derive(password, salt));
    derived.as_bytes().ct_eq(key.as_bytes()).into()
}
