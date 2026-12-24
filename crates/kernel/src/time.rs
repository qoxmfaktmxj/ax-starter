use sqlx::{
    Decode, Encode, Postgres, Type,
    encode::IsNull,
    error::BoxDynError,
    postgres::{PgArgumentBuffer, PgTypeInfo, PgValueRef},
};
use time::{Date, OffsetDateTime, PrimitiveDateTime, UtcOffset, macros::offset};

/// 업무 기준 시간대 Asia/Seoul의 UTC 오프셋. 일광절약시간이 없어 고정이다.
pub const BUSINESS_UTC_OFFSET: UtcOffset = offset!(+9);

/// 업무 기준 시간대 이름(TS `packages/core/time-zone.ts` `businessTimeZone`). SQL에는 바인드 파라미터로 넘긴다.
pub const BUSINESS_TIME_ZONE: &str = "Asia/Seoul";

/// JS Date가 나타낼 수 있는 가장 큰 시각(밀리초, ±8.64e15).
const JS_MAX_TIME: i64 = 8_640_000_000_000_000;
const DAY_MS: i64 = 86_400_000;

/// JS `new Date(ms).toISOString()`. 연이 0..=9999가 아니면 부호와 6자리 연도다.
/// JS Date 범위 밖이면 TS가 RangeError를 던지는 자리라 `None`이다.
pub fn js_iso_string(ms: i64) -> Option<String> {
    if ms.abs() > JS_MAX_TIME {
        return None;
    }
    let days = ms.div_euclid(DAY_MS);
    let rest = ms.rem_euclid(DAY_MS);
    let (y, m, d) = civil(days);
    let year = if (0..=9999).contains(&y) {
        format!("{y:04}")
    } else {
        format!("{}{:06}", if y < 0 { '-' } else { '+' }, y.abs())
    };
    Some(format!(
        "{year}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rest / 3_600_000,
        rest / 60_000 % 60,
        rest / 1000 % 60,
        rest % 1000
    ))
}

/// 시각의 Unix 밀리초(JS `Date#getTime`).
pub fn unix_ms(at: OffsetDateTime) -> i64 {
    i64::try_from(at.unix_timestamp_nanos().div_euclid(1_000_000)).unwrap_or_default()
}

/// 응답에 쓰는 시각 문자열([`js_iso_string`]). 나타낼 수 없는 시각이면 500이다.
pub fn timestamp(at: OffsetDateTime) -> Result<String, crate::ApiProblem> {
    js_iso_string(unix_ms(at)).ok_or_else(crate::ApiProblem::internal)
}

/// 1970-01-01부터 날짜 수의 그레고리력 연월일(H. Hinnant `civil_from_days`).
fn civil(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// `timestamp without time zone` 열을 UTC 벽시계로 읽고 쓰는 유일한 타입.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct DbTime(pub OffsetDateTime);

/// DB 서버 시각(TS `serverTime`, attendance/service.ts:91-96). TS는 `clock_timestamp()::text`를 JS Date로
/// 읽어 밀리초 아래를 버리므로 같은 정밀도로 자른다. `now()`와 달리 트랜잭션 안에서도 흐른다.
pub async fn server_time(tx: &mut crate::db::Tx) -> Result<OffsetDateTime, crate::ApiProblem> {
    sqlx::query_scalar!(r#"SELECT date_trunc('milliseconds', clock_timestamp()) AS "now!""#)
        .fetch_one(&mut **tx)
        .await
        .map_err(|error| crate::db::db_error(&error))
}

/// 요청에서는 DB 시각을 사용한다. 기한을 넘기는 시험은 같은 트랜잭션에서도 시각을 지정할 수 있다.
#[derive(Debug, Clone, Copy)]
pub enum Clock {
    Db,
    Fixed(OffsetDateTime),
}

impl Clock {
    pub async fn now(self, tx: &mut crate::db::Tx) -> Result<OffsetDateTime, crate::ApiProblem> {
        match self {
            Self::Db => server_time(tx).await,
            Self::Fixed(at) => Ok(at),
        }
    }
}

/// 업무 기준 시간대의 날짜.
pub fn business_date(at: OffsetDateTime) -> Date {
    at.to_offset(BUSINESS_UTC_OFFSET).date()
}

/// `YYYY-MM-DD`(TS `businessDate`가 내는 문자열, `date` 열의 text 형식).
pub fn iso_date(date: Date) -> String {
    format!(
        "{:04}-{:02}-{:02}",
        date.year(),
        u8::from(date.month()),
        date.day()
    )
}

/// 업무 기준 시간대의 오늘(TS `businessDate(new Date())`, 앱 시계). DB 시계는 [`db_today`]다.
pub fn app_today() -> String {
    iso_date(business_date(OffsetDateTime::now_utc()))
}

/// DB 시각([`server_time`])과 그 업무 기준 날짜(TS `businessDate(await serverTime(tx))`).
pub async fn db_today(
    tx: &mut crate::db::Tx,
) -> Result<(OffsetDateTime, String), crate::ApiProblem> {
    let now = server_time(tx).await?;
    Ok((now, iso_date(business_date(now))))
}

impl Type<Postgres> for DbTime {
    fn type_info() -> PgTypeInfo {
        <PrimitiveDateTime as Type<Postgres>>::type_info()
    }
}

impl<'r> Decode<'r, Postgres> for DbTime {
    fn decode(value: PgValueRef<'r>) -> Result<Self, BoxDynError> {
        Ok(Self(
            <PrimitiveDateTime as Decode<Postgres>>::decode(value)?.assume_utc(),
        ))
    }
}

impl Encode<'_, Postgres> for DbTime {
    fn encode_by_ref(&self, buf: &mut PgArgumentBuffer) -> Result<IsNull, BoxDynError> {
        let utc = self.0.to_offset(UtcOffset::UTC);
        PrimitiveDateTime::new(utc.date(), utc.time()).encode_by_ref(buf)
    }
}
