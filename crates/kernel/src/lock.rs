//! Advisory lock. TS와 같은 SQL, 같은 키 문자열로 잡아 전환 기간에 TS와 Rust 쓰기가 서로를 기다리게 한다.
//! TS 잠금 목록과 Rust 대응은 `scripts/lock-inventory.mjs`가 대조한다.

use sha2::{Digest, Sha256};

use crate::{
    ApiProblem,
    db::{Tx, db_error},
};

/// 트랜잭션이 끝날 때까지 `key` 문자열 잠금을 잡는다.
/// TS `select pg_advisory_xact_lock(hashtextextended(<key>, 0))`와 같은 SQL이다.
pub async fn xact_text(tx: &mut Tx, key: &str) -> Result<(), ApiProblem> {
    sqlx::query!("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", key)
        .execute(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    Ok(())
}

/// SHA-256 앞 8바이트를 signed big-endian으로 읽은 잠금 키.
/// TS `createHash("sha256").update(input).digest().readBigInt64BE(0)`과 같다
/// (employees/service.ts 일괄 편집, exports/processor.ts 출력).
pub fn sha256_key(input: &str) -> i64 {
    let hash = Sha256::digest(input.as_bytes());
    let mut first = [0_u8; 8];
    first.copy_from_slice(&hash[..8]);
    i64::from_be_bytes(first)
}
