#![allow(clippy::unwrap_used, clippy::expect_used)]

use ax_kernel::time::{DbTime, business_date};
use sqlx::PgPool;
use time::macros::{date, datetime};

#[sqlx::test]
async fn stored_wall_clock_reads_back_as_utc(pool: PgPool) {
    sqlx::query("CREATE TABLE stamps (at timestamp without time zone NOT NULL)")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO stamps (at) VALUES ('2026-12-14 15:00:00')")
        .execute(&pool)
        .await
        .unwrap();
    let read: DbTime = sqlx::query_scalar("SELECT at FROM stamps")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(read.0, datetime!(2026-12-14 15:00 UTC));
    assert_eq!(business_date(read.0), date!(2026 - 12 - 15));
}

#[sqlx::test]
async fn writes_utc_wall_clock(pool: PgPool) {
    let at = DbTime(datetime!(2026-12-15 00:00 +9));
    let text: String = sqlx::query_scalar("SELECT to_char($1, 'YYYY-MM-DD HH24:MI:SS')")
        .bind(at)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(text, "2026-12-14 15:00:00");
}
