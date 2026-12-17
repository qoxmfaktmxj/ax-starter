//! 품질 판정은 제출 순서 대신 검사 기준 순서로 기록한다.
use std::collections::{HashMap, HashSet};

use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::types::Json;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    CheckKind, InspectionReading, QualityCheck, conflict, invalid,
    quantity::{matches_decimal, scaled},
    service::require_item,
    snapshot::production_rows,
};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct InspectionFinding {
    pub code: String,
    pub value: String,
    pub note: String,
    pub passed: bool,
}

pub fn evaluate_checks(
    checks: &[QualityCheck],
    readings: &[InspectionReading],
) -> Result<Vec<InspectionFinding>, ApiProblem> {
    let values: HashMap<_, _> = readings.iter().map(|r| (&r.code, r)).collect();
    if values.len() != checks.len() || readings.len() != checks.len() {
        return Err(invalid("모든 검사 항목의 결과를 한 번씩 입력하세요."));
    }
    checks
        .iter()
        .map(|check| {
            let reading = values
                .get(&check.code)
                .ok_or_else(|| invalid("모든 검사 항목의 결과를 입력하세요."))?;
            let passed = match &check.kind {
                CheckKind::Visual => match reading.value.as_str() {
                    "PASS" => true,
                    "FAIL" => false,
                    _ => return Err(invalid("육안 검사 결과를 선택하세요.")),
                },
                CheckKind::Measured { min, max } => {
                    if !matches_decimal(&reading.value, 12, true) {
                        return Err(invalid("측정값을 소수점 여섯 자리 이내 숫자로 입력하세요."));
                    }
                    let value = scaled(&reading.value)?;
                    value >= scaled(min)? && value <= scaled(max)?
                }
            };
            if !passed && reading.note.is_empty() {
                return Err(invalid("부적합 항목의 내용을 입력하세요."));
            }
            Ok(InspectionFinding {
                code: reading.code.clone(),
                value: reading.value.clone(),
                note: reading.note.clone(),
                passed,
            })
        })
        .collect()
}

pub(super) async fn standard(
    tx: &mut Tx,
    org: Uuid,
    code: &str,
    item: Uuid,
    checks: &[QualityCheck],
) -> Result<Uuid, ApiProblem> {
    if checks.iter().map(|c| &c.code).collect::<HashSet<_>>().len() != checks.len() {
        return Err(invalid("검사 항목 코드를 중복 입력할 수 없습니다."));
    }
    for check in checks {
        if let CheckKind::Measured { min, max } = &check.kind
            && scaled(min)? > scaled(max)?
        {
            return Err(invalid("측정 허용 하한이 상한보다 클 수 없습니다."));
        }
    }
    require_item(tx, org, item).await?;
    sqlx::query_scalar!(
        "INSERT INTO manufacturing_quality_standards(org_id,code,item_id,checks)
         VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id",
        org,
        code,
        item,
        json!(checks)
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| conflict("이미 등록된 품질 기준 코드입니다."))
}

pub(super) async fn inspect(
    tx: &mut Tx,
    org: Uuid,
    entry_id: Uuid,
    standard_id: Uuid,
    readings: &[InspectionReading],
) -> Result<Uuid, ApiProblem> {
    let entry = production_rows(tx, org, Some(entry_id))
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| invalid("이 조직에 등록된 생산 실적을 선택하세요."))?;
    let checks = sqlx::query_scalar!(
        r#"SELECT checks AS "checks: Json<Vec<QualityCheck>>" FROM manufacturing_quality_standards
           WHERE id=$1 AND org_id=$2 AND item_id=$3"#,
        standard_id,
        org,
        entry.item_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("완제품의 품질 기준을 선택하세요."))?;
    let findings = evaluate_checks(&checks.0, readings)?;
    let passed = findings.iter().all(|r| r.passed);
    sqlx::query_scalar!(
        "INSERT INTO manufacturing_inspections(entry_id,standard_id,passed,findings)
         VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id",
        entry_id,
        standard_id,
        passed,
        json!(findings)
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| conflict("이미 판정을 확정한 생산 실적입니다."))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn exact_measurement_and_visual_notes_follow_check_order() {
        let checks = vec![
            QualityCheck {
                code: "A".into(),
                name: "치수".into(),
                kind: CheckKind::Measured {
                    min: "-1".into(),
                    max: "999999999999.000001".into(),
                },
            },
            QualityCheck {
                code: "B".into(),
                name: "외관".into(),
                kind: CheckKind::Visual,
            },
        ];
        let mut readings = vec![
            InspectionReading {
                code: "B".into(),
                value: "FAIL".into(),
                note: "흠집".into(),
            },
            InspectionReading {
                code: "A".into(),
                value: "999999999999.000001".into(),
                note: String::new(),
            },
        ];
        let findings = evaluate_checks(&checks, &readings).unwrap();
        assert_eq!(findings[0].code, "A");
        assert!(findings[0].passed && !findings[1].passed);
        readings[1].value = "999999999999.000002".into();
        assert_eq!(
            evaluate_checks(&checks, &readings).unwrap_err().message,
            "부적합 항목의 내용을 입력하세요."
        );
        readings[1].code = "B".into();
        assert_eq!(
            evaluate_checks(&checks, &readings).unwrap_err().code,
            "INVALID_MANUFACTURING_INPUT"
        );
    }
}
