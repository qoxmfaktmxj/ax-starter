use sqlx::{
    Decode, Encode, Postgres, Type,
    encode::IsNull,
    error::BoxDynError,
    postgres::{PgArgumentBuffer, PgTypeInfo, PgValueRef},
};
use time::{Date, OffsetDateTime, PrimitiveDateTime, UtcOffset, macros::offset};

/// 업무 기준 시간대 Asia/Seoul의 UTC 오프셋. 일광절약시간이 없어 고정이다.
pub const BUSINESS_UTC_OFFSET: UtcOffset = offset!(+9);

/// `timestamp without time zone` 열을 UTC 벽시계로 읽고 쓰는 유일한 타입.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct DbTime(pub OffsetDateTime);

/// 업무 기준 시간대의 날짜.
pub fn business_date(at: OffsetDateTime) -> Date {
    at.to_offset(BUSINESS_UTC_OFFSET).date()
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
