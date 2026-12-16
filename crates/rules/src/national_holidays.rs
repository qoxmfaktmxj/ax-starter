//! 국가 공휴일 데이터셋, 대체공휴일 규칙, 반영 미리보기 분류. TS `packages/core/national-holidays.ts`.
//!
//! 출처와 검증 기록: docs/attendance/NATIONAL_HOLIDAYS.md. 날짜를 바꾸면 TS와 함께 버전을 올린다.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::day_work::{shift_day, weekday};

/// 데이터셋 버전(TS `nationalHolidayDataset.version`).
pub const DATASET_VERSION: &str = "KR-2026.12.11";
/// 수동 등록 표지(TS `manualCalendarSource`).
pub const MANUAL_SOURCE: &str = "MANUAL";

// TS `NationalHolidayCategory`. OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "UPPERCASE")]
pub enum Category {
    Public,
    Substitute,
    Election,
    Temporary,
}

/// 대체 규칙. LUNAR는 설날/추석 연휴(일요일 또는 다른 공휴일과 겹칠 때), WEEKEND는 토요일, 일요일 또는
/// 다른 공휴일과 겹칠 때 대체한다. 규칙이 없으면 대체하지 않는다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Rule {
    Lunar,
    Weekend,
}

/// 데이터셋 항목(TS `DatasetHoliday`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DatasetHoliday {
    pub date: String,
    pub name: String,
    pub category: Category,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule: Option<Rule>,
}

// 공휴일(TS `NationalHoliday`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct NationalHoliday {
    pub date: String,
    pub name: String,
    pub category: Category,
}

/// 연도별 목록(TS `NationalHolidayYear`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NationalHolidayYear {
    pub holidays: Vec<NationalHoliday>,
    pub gaps: Vec<String>,
}

type Entry = (&'static str, &'static str, Category, Option<Rule>);

use Category::{Election, Public, Substitute};
use Rule::{Lunar, Weekend};

const Y2026: &[Entry] = &[
    ("2026-01-01", "1월 1일", Public, None),
    ("2026-02-16", "설날 연휴", Public, Some(Lunar)),
    ("2026-02-17", "설날", Public, Some(Lunar)),
    ("2026-02-18", "설날 연휴", Public, Some(Lunar)),
    ("2026-03-01", "삼일절", Public, Some(Weekend)),
    ("2026-03-02", "대체공휴일(삼일절)", Substitute, None),
    ("2026-05-01", "노동절", Public, Some(Weekend)),
    ("2026-05-05", "어린이날", Public, Some(Weekend)),
    ("2026-05-24", "부처님오신날", Public, Some(Weekend)),
    ("2026-05-25", "대체공휴일(부처님오신날)", Substitute, None),
    ("2026-06-03", "전국동시지방선거일", Election, None),
    ("2026-06-06", "현충일", Public, None),
    ("2026-07-17", "제헌절", Public, Some(Weekend)),
    ("2026-08-15", "광복절", Public, Some(Weekend)),
    ("2026-08-17", "대체공휴일(광복절)", Substitute, None),
    ("2026-09-24", "추석 연휴", Public, Some(Lunar)),
    ("2026-09-25", "추석", Public, Some(Lunar)),
    ("2026-09-26", "추석 연휴", Public, Some(Lunar)),
    ("2026-10-03", "개천절", Public, Some(Weekend)),
    ("2026-10-05", "대체공휴일(개천절)", Substitute, None),
    ("2026-10-09", "한글날", Public, Some(Weekend)),
    ("2026-12-25", "기독탄신일", Public, Some(Weekend)),
];

const Y2027: &[Entry] = &[
    ("2027-01-01", "1월 1일", Public, None),
    ("2027-02-06", "설날 연휴", Public, Some(Lunar)),
    ("2027-02-07", "설날", Public, Some(Lunar)),
    ("2027-02-08", "설날 연휴", Public, Some(Lunar)),
    ("2027-02-09", "대체공휴일(설날)", Substitute, None),
    ("2027-03-01", "삼일절", Public, Some(Weekend)),
    ("2027-05-01", "노동절", Public, Some(Weekend)),
    ("2027-05-03", "대체공휴일(노동절)", Substitute, None),
    ("2027-05-05", "어린이날", Public, Some(Weekend)),
    ("2027-05-13", "부처님오신날", Public, Some(Weekend)),
    ("2027-06-06", "현충일", Public, None),
    ("2027-07-17", "제헌절", Public, Some(Weekend)),
    ("2027-07-19", "대체공휴일(제헌절)", Substitute, None),
    ("2027-08-15", "광복절", Public, Some(Weekend)),
    ("2027-08-16", "대체공휴일(광복절)", Substitute, None),
    ("2027-09-14", "추석 연휴", Public, Some(Lunar)),
    ("2027-09-15", "추석", Public, Some(Lunar)),
    ("2027-09-16", "추석 연휴", Public, Some(Lunar)),
    ("2027-10-03", "개천절", Public, Some(Weekend)),
    ("2027-10-04", "대체공휴일(개천절)", Substitute, None),
    ("2027-10-09", "한글날", Public, Some(Weekend)),
    ("2027-10-11", "대체공휴일(한글날)", Substitute, None),
    ("2027-12-25", "기독탄신일", Public, Some(Weekend)),
    ("2027-12-27", "대체공휴일(기독탄신일)", Substitute, None),
];

/// 데이터셋이 있는 연도(TS `Object.keys(nationalHolidayDataset.years).map(Number)`).
pub const DATASET_YEARS: [i64; 2] = [2026, 2027];

fn entries(year: i64) -> Option<&'static [Entry]> {
    match year {
        2026 => Some(Y2026),
        2027 => Some(Y2027),
        _ => None,
    }
}

/// 데이터셋 원본 항목(대체 규칙 포함). 없는 연도는 `None`이다.
pub fn dataset_holidays(year: i64) -> Option<Vec<DatasetHoliday>> {
    Some(
        entries(year)?
            .iter()
            .map(|(date, name, category, rule)| DatasetHoliday {
                date: (*date).to_owned(),
                name: (*name).to_owned(),
                category: *category,
                rule: *rule,
            })
            .collect(),
    )
}

/// TS `nationalHolidays`: 연도별 목록(규칙 제외). 없는 연도는 `None`이다. 데이터 공백은 현재 없다.
pub fn national_holidays(year: i64) -> Option<NationalHolidayYear> {
    Some(NationalHolidayYear {
        holidays: entries(year)?
            .iter()
            .map(|(date, name, category, _)| NationalHoliday {
                date: (*date).to_owned(),
                name: (*name).to_owned(),
                category: *category,
            })
            .collect(),
        gaps: Vec::new(),
    })
}

/// TS `deriveSubstituteHolidays`(관공서의 공휴일에 관한 규정 제3조). 대체 사유 하나마다 사유일(설날/추석은 연휴
/// 마지막 날) 다음의 첫 번째 비공휴일을 하나씩 배정한다.
pub fn derive_substitute_holidays(holidays: &[DatasetHoliday]) -> Vec<String> {
    let base: Vec<&DatasetHoliday> = holidays
        .iter()
        .filter(|h| h.category != Category::Substitute)
        .collect();
    let lunar_dates: BTreeSet<&str> = base
        .iter()
        .filter(|h| h.rule == Some(Rule::Lunar))
        .map(|h| h.date.as_str())
        .collect();
    let mut by_date: BTreeMap<&str, Vec<&DatasetHoliday>> = BTreeMap::new();
    for h in &base {
        by_date.entry(h.date.as_str()).or_default().push(h);
    }
    let mut triggers: Vec<String> = Vec::new();
    for (date, list) in &by_date {
        let lunar = list.iter().filter(|h| h.rule == Some(Rule::Lunar)).count();
        let weekend = list
            .iter()
            .filter(|h| h.rule == Some(Rule::Weekend))
            .count();
        let others = list.len() - 1;
        let count = match weekday(date) {
            0 => lunar + weekend,
            6 => weekend + lunar.min(others),
            _ => (lunar + weekend).min(others),
        };
        let mut after = (*date).to_owned();
        if lunar > 0 {
            while lunar_dates.contains(shift_day(&after, 1).as_str()) {
                after = shift_day(&after, 1);
            }
        }
        for _ in 0..count {
            triggers.push(after.clone());
        }
    }
    triggers.sort();
    let mut taken: BTreeSet<String> = base.iter().map(|h| h.date.clone()).collect();
    let mut result = Vec::new();
    for after in triggers {
        let mut candidate = shift_day(&after, 1);
        while matches!(weekday(&candidate), 0 | 6) || taken.contains(&candidate) {
            candidate = shift_day(&candidate, 1);
        }
        taken.insert(candidate.clone());
        result.push(candidate);
    }
    result.sort();
    result
}

/// 조직 달력 항목(TS `CalendarMarkSource`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct CalendarMarkSource {
    pub date: String,
    pub kind: String,
    pub name: String,
    pub source: String,
}

// TS `NationalHolidayStatus`. 선언 순서가 `counts` 키 순서다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "UPPERCASE")]
pub enum Status {
    Add,
    Exists,
    Conflict,
    Blocked,
    Stale,
}

impl Status {
    pub const ALL: [Self; 5] = [
        Self::Add,
        Self::Exists,
        Self::Conflict,
        Self::Blocked,
        Self::Stale,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Add => "ADD",
            Self::Exists => "EXISTS",
            Self::Conflict => "CONFLICT",
            Self::Blocked => "BLOCKED",
            Self::Stale => "STALE",
        }
    }
}

// TS `NationalHolidayBlock`. 선언 순서가 사유 순서다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "UPPERCASE")]
pub enum Block {
    Closed,
    Payroll,
    Leave,
}

// 이미 있는 달력 항목(TS `existing`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Existing {
    pub kind: String,
    pub name: String,
    pub source: String,
}

// 조직 하나의 분류 결과(TS `NationalHolidayRow`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct NationalHolidayRow {
    pub date: String,
    pub name: String,
    #[schema(required = true)]
    pub category: Option<Category>,
    pub status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub existing: Option<Existing>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub blocks: Option<Vec<Block>>,
}

/// TS `classifyNationalHolidays`: 날짜순 분류. 명시 항목이 언제나 우선하며 데이터셋에서 만든 항목이 현재
/// 데이터셋에 없으면 STALE로만 보여 준다. 같은 날짜의 항목이 여럿이면 마지막 것을 쓴다(TS `new Map`).
pub fn classify_national_holidays(
    holidays: &[NationalHoliday],
    marks: &[CalendarMarkSource],
    blocks: impl Fn(&str) -> Vec<Block>,
) -> Vec<NationalHolidayRow> {
    let by_date: BTreeMap<&str, &CalendarMarkSource> = marks
        .iter()
        .map(|mark| (mark.date.as_str(), mark))
        .collect();
    let dates: BTreeSet<&str> = holidays.iter().map(|h| h.date.as_str()).collect();
    let existing = |mark: &CalendarMarkSource| Existing {
        kind: mark.kind.clone(),
        name: mark.name.clone(),
        source: mark.source.clone(),
    };
    let mut rows: Vec<NationalHolidayRow> = holidays
        .iter()
        .map(|h| {
            let row = |status, existing, blocks| NationalHolidayRow {
                date: h.date.clone(),
                name: h.name.clone(),
                category: Some(h.category),
                status,
                existing,
                blocks,
            };
            if let Some(mark) = by_date.get(h.date.as_str()) {
                let status = if mark.kind == "HOLIDAY" {
                    Status::Exists
                } else {
                    Status::Conflict
                };
                return row(status, Some(existing(mark)), None);
            }
            let reasons = blocks(&h.date);
            if reasons.is_empty() {
                row(Status::Add, None, None)
            } else {
                row(Status::Blocked, None, Some(reasons))
            }
        })
        .collect();
    for mark in marks {
        if mark.source != MANUAL_SOURCE && !dates.contains(mark.date.as_str()) {
            rows.push(NationalHolidayRow {
                date: mark.date.clone(),
                name: mark.name.clone(),
                category: None,
                status: Status::Stale,
                existing: Some(existing(mark)),
                blocks: None,
            });
        }
    }
    // Array#sort는 안정 정렬이다.
    rows.sort_by(|a, b| a.date.cmp(&b.date));
    rows
}
