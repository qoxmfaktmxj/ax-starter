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

#[test]
fn js_iso_string_matches_date_to_iso_string() {
    use ax_kernel::time::js_iso_string;
    // 기대값은 Node 24 `new Date(ms).toISOString()`으로 잰 값이다. 범위 밖은 RangeError다.
    for (ms, expected) in [
        (0, "1970-01-01T00:00:00.000Z"),
        (-1, "1969-12-31T23:59:59.999Z"),
        (981_173_106_789, "2001-02-03T04:05:06.789Z"),
        (8_640_000_000_000_000, "+275760-09-13T00:00:00.000Z"),
        (-8_640_000_000_000_000, "-271821-04-20T00:00:00.000Z"),
        (253_402_300_800_000, "+010000-01-01T00:00:00.000Z"),
        (-62_167_219_200_000, "0000-01-01T00:00:00.000Z"),
        (-62_167_219_200_001, "-000001-12-31T23:59:59.999Z"),
    ] {
        assert_eq!(js_iso_string(ms).as_deref(), Some(expected), "{ms}");
    }
    assert_eq!(js_iso_string(8_640_000_000_000_001), None);
    assert_eq!(js_iso_string(-8_640_000_000_000_001), None);
    assert_eq!(ax_kernel::time::BUSINESS_TIME_ZONE, "Asia/Seoul");
}
