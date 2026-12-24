//! 설비 상태와 효율(가동률, 성능, 양품률, OEE), 정지와 불량 순위. 근무조와 현장 기록의 구간만으로 계산한다.
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    db::{Tx, db_error},
    time::{BUSINESS_TIME_ZONE, business_date, iso_date, server_time},
};
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, types::Json};
use std::collections::HashMap;
use time::{Date, Duration, OffsetDateTime};
use utoipa::ToSchema;
use uuid::Uuid;

use super::{MesTime, open};

#[derive(Debug, Deserialize)]
struct Machine {
    id: Uuid,
    run: i32,
    planned: Option<i32>,
}

#[derive(Debug, PartialEq, Serialize, Deserialize, ToSchema)]
struct MesStop {
    id: Uuid,
    name: String,
    #[schema(pattern = "^(PLANNED|BREAKDOWN|SETUP|WAIT)$")]
    loss: String,
    count: i64,
    seconds: i64,
}

#[derive(Debug, PartialEq, Serialize, ToSchema)]
struct MesDefect {
    id: Uuid,
    name: String,
    count: i64,
    quantity: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MesEquipmentPerformance {
    id: Uuid,
    code: String,
    name: String,
    work_center_id: Uuid,
    #[schema(pattern = "^(RUNNING|STOPPED|IDLE)$")]
    state: String,
    #[schema(required)]
    since: Option<MesTime>,
    #[schema(required)]
    order_code: Option<String>,
    #[schema(required)]
    operation: Option<String>,
    #[schema(required)]
    reason: Option<String>,
    /// 근무조가 없으면 비운다.
    #[schema(required)]
    planned_seconds: Option<i32>,
    run_seconds: i32,
    good: String,
    scrap: String,
    /// 네 비율은 분모가 없거나 0이면 비운다.
    #[schema(required)]
    availability: Option<f64>,
    #[schema(required)]
    performance: Option<f64>,
    #[schema(required)]
    quality: Option<f64>,
    #[schema(required)]
    oee: Option<f64>,
}

#[derive(Debug, Serialize, ToSchema)]
pub(super) struct MesPerformance {
    #[schema(format = Date)]
    from: String,
    #[schema(format = Date)]
    to: String,
    equipment: Vec<MesEquipmentPerformance>,
    stops: Vec<MesStop>,
    defects: Vec<MesDefect>,
}

/// 오늘을 포함한 최근 `days`일. 진행 중인 구간은 조회 시각까지 센다.
pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    selected: Option<&str>,
    days: i64,
) -> Result<MesPerformance, ApiProblem> {
    let (mut tx, scope) = open(pool, session, Permission::ManufacturingManage, selected).await?;
    let now = server_time(&mut tx).await?;
    let to = business_date(now);
    let from = to - Duration::days(days - 1);
    let performance = measure(&mut tx, scope.org_id, from, to, now).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(performance)
}

async fn measure(
    tx: &mut Tx,
    org: Option<Uuid>,
    from: Date,
    to: Date,
    now: OffsetDateTime,
) -> Result<MesPerformance, ApiProblem> {
    let times = sqlx::query_file!(
        "src/mes/sql/times.sql",
        org,
        from,
        to,
        now,
        BUSINESS_TIME_ZONE
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let machines: HashMap<Uuid, Machine> =
        times.machines.0.into_iter().map(|m| (m.id, m)).collect();
    let rows = sqlx::query_file!(
        "src/mes/sql/equipment.sql",
        org,
        from,
        to,
        BUSINESS_TIME_ZONE
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let equipment = rows
        .into_iter()
        .map(|r| {
            let (run, planned) = machines
                .get(&r.id)
                .map_or((0, None), |m| (m.run, m.planned));
            let availability = planned
                .filter(|planned| *planned > 0)
                .map(|planned| f64::from(run) / f64::from(planned));
            let performance = (run > 0).then(|| r.standard / f64::from(run));
            let quality = r.quality;
            MesEquipmentPerformance {
                id: r.id,
                code: r.code,
                name: r.name,
                work_center_id: r.work_center_id,
                state: r.state,
                since: r.since,
                order_code: r.order_code,
                operation: r.operation,
                reason: r.reason,
                planned_seconds: planned,
                run_seconds: run,
                good: r.good,
                scrap: r.scrap,
                availability,
                performance,
                quality,
                oee: availability
                    .zip(performance)
                    .zip(quality)
                    .map(|((a, p), q)| a * p * q),
            }
        })
        .collect();
    let defects = sqlx::query_as!(
        MesDefect,
        r#"SELECT r.id,r.name,count(*) AS "count!",trim_scale(sum(e.scrap))::text AS "quantity!"
           FROM mes_live_events e JOIN mes_reasons r ON r.id=e.reason_id
           WHERE r.org_id=$1 AND e.scrap>0 AND e.at>=$2::date::timestamp AT TIME ZONE $4
             AND e.at<($3::date+1)::timestamp AT TIME ZONE $4
           GROUP BY r.id ORDER BY sum(e.scrap) DESC,r.name"#,
        org,
        from,
        to,
        BUSINESS_TIME_ZONE
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(MesPerformance {
        from: iso_date(from),
        to: iso_date(to),
        equipment,
        stops: times.stops.0,
        defects,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::db;
    use serde_json::Value;
    use std::{fs, path::Path};
    use time::{Month, Time};

    const FACTORY: &str = include_str!("../../tests/fixtures/mes-performance.sql");

    async fn factory(pool: &PgPool) -> Uuid {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
        let journal: Value =
            serde_json::from_str(&fs::read_to_string(dir.join("meta/_journal.json")).unwrap())
                .unwrap();
        for entry in journal["entries"].as_array().unwrap() {
            let file = dir.join(format!("{}.sql", entry["tag"].as_str().unwrap()));
            sqlx::raw_sql(&fs::read_to_string(file).unwrap())
                .execute(pool)
                .await
                .unwrap();
        }
        sqlx::raw_sql(FACTORY).execute(pool).await.unwrap();
        Uuid::from_u128(0xa0)
    }

    /// 2026-12-17(목)부터 12-21(월)까지, 조회 시각은 월요일 15시다.
    async fn measured(pool: &PgPool, org: Uuid) -> MesPerformance {
        let day = |d| Date::from_calendar_date(2026, Month::December, d).unwrap();
        let now = day(21)
            .with_time(Time::from_hms(6, 0, 0).unwrap())
            .assume_utc();
        let mut tx = db::begin(pool).await.unwrap();
        measure(&mut tx, Some(org), day(17), day(21), now)
            .await
            .unwrap()
    }

    fn close(actual: Option<f64>, expected: f64) {
        assert!(
            actual.is_some_and(|value| (value - expected).abs() < 1e-9),
            "{actual:?} != {expected}"
        );
    }

    fn stops(performance: &MesPerformance) -> Vec<(&str, i64, i64)> {
        performance
            .stops
            .iter()
            .map(|s| (s.name.as_str(), s.count, s.seconds))
            .collect()
    }

    #[sqlx::test]
    async fn the_four_rates_match_a_hand_calculation(pool: PgPool) {
        let org = factory(&pool).await;
        let result = measured(&pool, org).await;
        assert_eq!(result.equipment.len(), 2);

        // 근무 시간: 수 야간 5.5 + 목 주간 8 + 목 야간 7.5 + 토(대체 근무) 15.5 + 월 6 = 42.5시간. 금요일은 휴일이다.
        // 가동: 목 0-1시 + 8-10시 + 11-14시 + 14:30-15시 + 15-16시 + 일 10-11시 + 월 14-15시 = 9.5시간.
        // 계획: 42.5 - 예방 정비 1 + 점심시간 가동 1 + 일요일 가동 1 = 43.5시간.
        let press = &result.equipment[0];
        assert_eq!(press.run_seconds, 34_200);
        assert_eq!(press.planned_seconds, Some(156_600));
        assert_eq!((press.good.as_str(), press.scrap.as_str()), ("550", "10"));
        close(press.availability, 34_200. / 156_600.);
        // (510개 x 36초 + 50개 x 60초) / 9.5시간
        close(press.performance, 21_360. / 34_200.);
        close(press.quality, 550. / 560.);
        close(press.oee, 21_360. / 156_600. * (550. / 560.));
        assert_eq!(press.state, "RUNNING");
        assert_eq!(press.operation.as_deref(), Some("월요일 가동"));

        // 월 9-10시만 돌고 고장으로 섰다. 만든 것이 없어 양품률과 OEE는 비운다.
        let saw = &result.equipment[1];
        assert_eq!(
            (saw.run_seconds, saw.planned_seconds),
            (3600, Some(153_000))
        );
        close(saw.performance, 0.);
        assert_eq!((saw.quality, saw.oee), (None, None));
        assert_eq!(saw.state, "STOPPED");
        assert_eq!(saw.reason.as_deref(), Some("고장"));

        // 고장 10-15시에서 점심 1시간을 뺀다. 자재 대기 14-15시 중 14:30부터는 다른 작업이 돌았다.
        assert_eq!(
            stops(&result),
            [
                ("고장", 1, 14_400),
                ("예방 정비", 1, 3600),
                ("자재 대기", 1, 1800)
            ]
        );
        assert_eq!(result.defects.len(), 1);
        assert_eq!(result.defects[0].quantity, "10");
    }

    #[sqlx::test]
    async fn without_a_shift_only_measured_times_are_reported(pool: PgPool) {
        let org = factory(&pool).await;
        sqlx::raw_sql("UPDATE mes_shifts SET active=false")
            .execute(&pool)
            .await
            .unwrap();
        let result = measured(&pool, org).await;
        let press = &result.equipment[0];
        assert_eq!((press.run_seconds, press.planned_seconds), (34_200, None));
        assert_eq!((press.availability, press.oee), (None, None));
        close(press.performance, 21_360. / 34_200.);
        assert_eq!(stops(&result)[0], ("고장", 1, 18_000));
    }
}
