//! 간이세액표와 지급일별 자녀 세액공제. TS packages/server/payroll/withholding.ts.
use super::access::require_manager;
use crate::policy;
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{self, db_error},
    time::iso_date,
    validate::{Fields, is_iso_date},
    write,
};
use ax_rules::{attendance::parse_date, payroll_tax::whole_won};
use axum::http::StatusCode;
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;
use std::sync::OnceLock;
use time::Date;
use utoipa::{
    ToSchema,
    openapi::{ObjectBuilder, Type},
};

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WithholdingInputs {
    #[schema(pattern = "^(0|[1-9][0-9]{0,13})$")]
    pub taxable_monthly: String,
    #[schema(minimum = 1, maximum = 1000)]
    pub family_count: i32,
    #[schema(minimum = 0, maximum = 999)]
    pub eligible_children: i32,
    #[schema(minimum = 80, maximum = 120, multiple_of = 20)]
    pub rate: i32,
    #[schema(schema_with = resident_main)]
    pub regular_resident_main: bool,
}

fn resident_main() -> ObjectBuilder {
    ObjectBuilder::new()
        .schema_type(Type::Boolean)
        .enum_values(Some([true]))
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WithholdingQuery {
    #[schema(format = Date)]
    pub pay_date: String,
    pub inputs: WithholdingInputs,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WithholdingQuote {
    #[schema(format = Date)]
    pub pay_date: String,
    pub rate: i32,
    pub basis_tax: String,
    pub child_credit: String,
    pub adjusted_tax: String,
    pub income_tax: String,
    #[schema(format = Date)]
    pub effective_from: String,
    pub source_sha256: String,
    pub source_url: String,
}

fn invalid() -> ApiProblem {
    ApiProblem::invalid("지급일, 과세 월급, 공제대상가족과 자녀 수를 확인하세요.")
}

impl WithholdingInputs {
    fn valid(&self) -> bool {
        whole_won(&self.taxable_monthly, 14)
            && (1..=1000).contains(&self.family_count)
            && (0..self.family_count).contains(&self.eligible_children)
            && matches!(self.rate, 80 | 100 | 120)
            && self.regular_resident_main
    }

    pub fn parse(value: &Value) -> Option<Self> {
        let mut f = Fields::new(value.as_object()?);
        f.strict(&[
            "taxableMonthly",
            "familyCount",
            "eligibleChildren",
            "rate",
            "regularResidentMain",
        ]);
        let input = Self {
            taxable_monthly: f.string("taxableMonthly")?.to_owned(),
            family_count: f.int("familyCount", 1., Some(1000.))? as i32,
            eligible_children: f.int("eligibleChildren", 0., Some(999.))? as i32,
            rate: f.int("rate", 80., Some(120.))? as i32,
            regular_resident_main: value["regularResidentMain"].as_bool()?,
        };
        (!f.failed() && input.valid()).then_some(input)
    }
}

impl WithholdingQuery {
    pub fn parse(raw: &Value) -> Result<Self, ApiProblem> {
        let obj = raw.as_object().ok_or_else(invalid)?;
        let day = raw["payDate"]
            .as_str()
            .filter(|d| is_iso_date(d))
            .ok_or_else(invalid)?;
        if obj.len() != 2 {
            return Err(invalid());
        }
        Ok(Self {
            pay_date: day.to_owned(),
            inputs: WithholdingInputs::parse(&raw["inputs"]).ok_or_else(invalid)?,
        })
    }
}

type Table = Vec<[i64; 13]>;
static TABLE: OnceLock<Result<Table, serde_json::Error>> = OnceLock::new();
const SOURCE_PREFIX: &str = "https://teht.hometax.go.kr/doc/sf/a/a/%EA%B7%BC%EB%A1%9C%EC%86%8C%EB%93%9D%20%EA%B0%84%EC%9D%B4%EC%84%B8%EC%95%A1%ED%91%9C_";

fn period_error() -> ApiProblem {
    ApiProblem::new(
        StatusCode::UNPROCESSABLE_ENTITY,
        "WITHHOLDING_PERIOD",
        "2024년 3월 1일 이후 지급분만 조회할 수 있습니다.",
    )
}

// 고액 구간은 가산액과 한계세율을 모두 1/10000원 단위로 계산한다.
fn additional_tax(salary: i128) -> i128 {
    let (lower, fixed, points) = match salary {
        ..=10_000_000 => return 0,
        10_000_001..=14_000_000 => (10_000_000, 25_000, 3430),
        14_000_001..=28_000_000 => (14_000_000, 1_397_000, 3724),
        28_000_001..=30_000_000 => (28_000_000, 6_610_600, 3920),
        30_000_001..=45_000_000 => (30_000_000, 7_394_600, 4000),
        45_000_001..=87_000_000 => (45_000_000, 13_394_600, 4200),
        _ => (87_000_000, 31_034_600, 4500),
    };
    fixed * 10_000i128 + (salary - lower) * points
}

pub fn quote_withholding(
    pay_date: Date,
    input: &WithholdingInputs,
) -> Result<WithholdingQuote, ApiProblem> {
    if !input.valid() {
        return Err(invalid());
    }
    quote_profile_withholding(pay_date, input)
}

pub(super) fn source_for_date(day: &str) -> Option<(&'static str, &'static str, [i128; 3])> {
    if day >= "2026-03-01" {
        Some((
            "2026-03-01",
            "7b5acca8405fc40ddcc8524db65f067eb5eff267b5a8c2d1b2fde2c129490346",
            [20830_i128, 45830, 33330],
        ))
    } else if day >= "2024-03-01" {
        Some((
            "2024-03-01",
            "ccb2607de97e64c4828396dec53fb90acf8dd9ed9cf6770d598aa9b83219ca53",
            [12500, 29160, 25000],
        ))
    } else {
        None
    }
}

pub(super) fn quote_profile_withholding(
    pay_date: Date,
    input: &WithholdingInputs,
) -> Result<WithholdingQuote, ApiProblem> {
    let day = iso_date(pay_date);
    let (effective_from, sha, credits) = source_for_date(&day).ok_or_else(period_error)?;
    // 프로필 적용 시 입력은 기본급과 수당을 합산한 원 단위 값이다.
    // TS Number(input.taxableMonthly)가 BigInt로 바뀌기 전의 정수 정밀도를 맞춘다.
    let salary = input
        .taxable_monthly
        .parse::<f64>()
        .map_err(|_| invalid())? as i64;
    let table = TABLE
        .get_or_init(|| serde_json::from_slice(include_bytes!("../../data/withholding-table.json")))
        .as_ref()
        .map_err(|_| ApiProblem::internal())?;
    let row = if salary > 10_000_000 {
        table.last()
    } else {
        table.iter().find(|r| r[0] <= salary && salary < r[1])
    };
    let family = input.family_count;
    let basis = row.map_or(0, |r| {
        let capped = family.min(11) as usize;
        i128::from(r[capped + 1]) - i128::from(r[11] - r[12]) * i128::from((family - 11).max(0))
    });
    let unrounded = basis * 10_000 + additional_tax(i128::from(salary));
    let credit = match input.eligible_children {
        0 => 0,
        1 => credits[0],
        n => credits[1] + i128::from(n - 2) * credits[2],
    };
    let adjusted = (unrounded - credit * 10_000).max(0) * i128::from(input.rate) / 10_000_000 * 10;
    Ok(WithholdingQuote {
        pay_date: day,
        rate: input.rate,
        basis_tax: (unrounded.max(0) / 10_000).to_string(),
        child_credit: credit.to_string(),
        adjusted_tax: adjusted.to_string(),
        income_tax: if adjusted < 1000 { 0 } else { adjusted }.to_string(),
        effective_from: effective_from.to_owned(),
        source_sha256: sha.to_owned(),
        source_url: format!("{SOURCE_PREFIX}{}.xlsx", effective_from.replace('-', ".")),
    })
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    raw: &Value,
) -> Result<WithholdingQuote, ApiProblem> {
    let parsed = WithholdingQuery::parse(raw)?;
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, policy).await?;
    require_manager(session, &actor, false)?;
    let day = parse_date(&parsed.pay_date).ok_or_else(invalid)?;
    let quote = quote_withholding(day, &parsed.inputs)?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(quote)
}
