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

#[test]
fn timestamp_is_utc_with_truncated_milliseconds() {
    use ax_kernel::time::timestamp;
    use time::macros::datetime;
    let at = datetime!(2027-01-31 23:59:58.123456 +09:00);
    assert_eq!(timestamp(at).unwrap(), "2027-01-31T14:59:58.123Z");
    let whole = datetime!(2027-02-01 00:00:00 UTC);
    assert_eq!(timestamp(whole).unwrap(), "2027-02-01T00:00:00.000Z");
}

#[test]
fn iso_date_is_four_digit_year_date_text() {
    use ax_kernel::time::iso_date;
    assert_eq!(iso_date(date!(2026 - 02 - 03)), "2026-02-03");
    assert_eq!(iso_date(date!(0999 - 12 - 31)), "0999-12-31");
    assert_eq!(iso_date(date!(9998 - 12 - 31)), "9998-12-31");
    let today = ax_kernel::time::app_today();
    assert_eq!(
        today,
        iso_date(business_date(time::OffsetDateTime::now_utc()))
    );
}

/// `db_today`는 DB 시각과 그 서울 날짜다(TS `businessDate(await serverTime(tx))`).
#[sqlx::test]
async fn db_today_is_seoul_date_of_db_clock(pool: PgPool) {
    let mut tx = ax_kernel::db::begin(&pool).await.unwrap();
    let (now, today) = ax_kernel::time::db_today(&mut tx).await.unwrap();
    let seoul: String = sqlx::query_scalar(
        "SELECT to_char($1::timestamptz AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD')",
    )
    .bind(now)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(today, seoul);
    tx.rollback().await.unwrap();
}

/// TS `serverTime`(attendance/service.ts:91-96)은 `clock_timestamp()::text`를 JS Date로 읽어 밀리초까지만 남는다.
#[sqlx::test]
async fn server_time_is_db_clock_in_milliseconds(pool: PgPool) {
    let mut tx = ax_kernel::db::begin(&pool).await.unwrap();
    let before: time::OffsetDateTime = sqlx::query_scalar("SELECT now()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let first = ax_kernel::time::server_time(&mut tx).await.unwrap();
    let second = ax_kernel::time::Clock::Db.now(&mut tx).await.unwrap();
    assert_eq!(first.nanosecond() % 1_000_000, 0);
    assert!(first >= before - time::Duration::milliseconds(1));
    // clock_timestamp()라 같은 트랜잭션에서도 흐른다(now()는 트랜잭션 시작 시각에 고정된다).
    assert!(second >= first);
    tx.rollback().await.unwrap();
}

#[sqlx::test]
async fn fixed_clock_keeps_the_instant_across_seoul_midnight(pool: PgPool) {
    let mut tx = ax_kernel::db::begin(&pool).await.unwrap();
    let instant = datetime!(2026-01-31 15:00 UTC);
    let clock = ax_kernel::time::Clock::Fixed(instant);
    assert_eq!(clock.now(&mut tx).await.unwrap(), instant);
    assert_eq!(
        business_date(clock.now(&mut tx).await.unwrap()),
        date!(2026 - 02 - 01)
    );
}
