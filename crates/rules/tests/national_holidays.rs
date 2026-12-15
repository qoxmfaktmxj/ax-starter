#![allow(clippy::unwrap_used, clippy::expect_used)]

//! TS `tests/unit/national-holidays.test.ts`의 사례와 `scripts/rule-vectors.mjs national-holidays` 벡터.

use std::collections::BTreeMap;

use ax_rules::national_holidays::{
    Block, CalendarMarkSource, Category, DATASET_VERSION, DATASET_YEARS, DatasetHoliday,
    NationalHoliday, Rule, Status, classify_national_holidays, dataset_holidays,
    derive_substitute_holidays, national_holidays,
};
use serde_json::{Value, json};

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/national-holidays.json")).unwrap()
}

fn from<T: serde::de::DeserializeOwned>(value: &Value) -> T {
    serde_json::from_value(value.clone()).unwrap()
}

fn dates(year: i64, category: Option<Category>) -> Vec<String> {
    national_holidays(year)
        .map(|y| y.holidays)
        .unwrap_or_default()
        .into_iter()
        .filter(|h| category.is_none_or(|c| h.category == c))
        .map(|h| h.date)
        .collect()
}

fn holiday(date: &str, rule: Option<Rule>) -> DatasetHoliday {
    DatasetHoliday {
        date: date.to_owned(),
        name: "가상".to_owned(),
        category: Category::Public,
        rule,
    }
}

#[test]
fn lunar_saturday_is_not_substituted_but_sunday_is() {
    let lunar = |days: [&str; 3]| days.map(|d| holiday(d, Some(Rule::Lunar)));
    assert!(
        derive_substitute_holidays(&lunar(["2026-09-24", "2026-09-25", "2026-09-26"])).is_empty()
    );
    assert_eq!(
        derive_substitute_holidays(&lunar(["2027-02-06", "2027-02-07", "2027-02-08"])),
        ["2027-02-09"]
    );
}

#[test]
fn no_rule_holidays_are_not_substituted() {
    let list = ["2022-01-01", "2027-06-06", "2026-06-06"].map(|d| holiday(d, None));
    assert!(derive_substitute_holidays(&list).is_empty());
}

#[test]
fn dataset_matches_ts() {
    let fixture = fixture();
    let dataset = &fixture["dataset"];
    assert_eq!(dataset["version"], DATASET_VERSION);
    let years: Vec<String> = dataset["years"]
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect();
    assert_eq!(years, DATASET_YEARS.map(|y| y.to_string()));
    for year in DATASET_YEARS {
        let entry = &dataset["years"][year.to_string()];
        assert_eq!(
            serde_json::to_value(dataset_holidays(year).unwrap()).unwrap(),
            entry["holidays"]
        );
        assert_eq!(entry["gaps"], json!([]));
    }
    for case in fixture["years"].as_array().unwrap() {
        let year = case["year"].as_i64().unwrap();
        assert_eq!(
            serde_json::to_string(&national_holidays(year)).unwrap(),
            case["serialized"].as_str().unwrap(),
            "{year}"
        );
    }
}

#[test]
fn dataset_years_are_sorted_unique_and_derived() {
    for year in DATASET_YEARS {
        let list = national_holidays(year).unwrap().holidays;
        assert!(list.iter().all(|h| h.date.starts_with(&format!("{year}-"))));
        let mut sorted: Vec<&str> = list.iter().map(|h| h.date.as_str()).collect();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(
            sorted,
            list.iter().map(|h| h.date.as_str()).collect::<Vec<_>>()
        );
        assert_eq!(
            dates(year, Some(Category::Substitute)),
            derive_substitute_holidays(&dataset_holidays(year).unwrap())
        );
        let text = serde_json::to_string(&dataset_holidays(year)).unwrap();
        assert!(!text.contains(['\u{b7}', '\u{2013}', '\u{2014}']));
    }
    assert!(national_holidays(2025).is_none());
}

#[test]
fn year_2026_and_2027_lists() {
    assert_eq!(
        dates(2026, Some(Category::Substitute)),
        ["2026-03-02", "2026-05-25", "2026-08-17", "2026-10-05"]
    );
    assert_eq!(dates(2026, Some(Category::Election)), ["2026-06-03"]);
    let public = dates(2026, Some(Category::Public));
    assert!(public.contains(&"2026-05-01".to_owned()) && public.contains(&"2026-07-17".to_owned()));
    let all = dates(2026, None);
    assert_eq!(all.len(), 22);
    assert!(all.contains(&"2026-02-17".to_owned()) && all.contains(&"2026-09-25".to_owned()));
    assert!(!all.contains(&"2026-09-28".to_owned()));
    assert_eq!(
        dates(2027, Some(Category::Substitute)),
        [
            "2027-02-09",
            "2027-05-03",
            "2027-07-19",
            "2027-08-16",
            "2027-10-04",
            "2027-10-11",
            "2027-12-27"
        ]
    );
    assert_eq!(dates(2027, None).len(), 24);
    assert!(dates(2027, Some(Category::Election)).is_empty());
}

#[test]
fn derive_matches_ts_vectors() {
    for case in fixture()["derive"].as_array().unwrap() {
        let list: Vec<DatasetHoliday> = from(&case["holidays"]);
        assert_eq!(
            json!(derive_substitute_holidays(&list)),
            case["result"],
            "{case}"
        );
    }
}

#[test]
fn classify_preview_rows() {
    let holidays: Vec<NationalHoliday> = from(&json!([
        { "date": "2026-03-01", "name": "삼일절", "category": "PUBLIC" },
        { "date": "2026-03-02", "name": "대체공휴일", "category": "SUBSTITUTE" },
        { "date": "2026-05-05", "name": "어린이날", "category": "PUBLIC" },
        { "date": "2026-06-03", "name": "선거일", "category": "ELECTION" },
        { "date": "2026-10-09", "name": "한글날", "category": "PUBLIC" },
    ]));
    let marks: Vec<CalendarMarkSource> = from(&json!([
        { "date": "2026-03-01", "kind": "HOLIDAY", "name": "창립", "source": "MANUAL" },
        { "date": "2026-03-02", "kind": "WORKDAY", "name": "대체 근무", "source": "MANUAL" },
        { "date": "2026-06-03", "kind": "WORKDAY", "name": "근무", "source": "MANUAL" },
        { "date": "2026-07-01", "kind": "HOLIDAY", "name": "삭제된 날", "source": "KR-2026.01.01" },
    ]));
    let rows = classify_national_holidays(&holidays, &marks, |date| {
        if date == "2026-05-05" {
            vec![Block::Closed, Block::Payroll]
        } else {
            vec![]
        }
    });
    let summary: Vec<(&str, Status)> = rows.iter().map(|r| (r.date.as_str(), r.status)).collect();
    assert_eq!(
        summary,
        [
            ("2026-03-01", Status::Exists),
            ("2026-03-02", Status::Conflict),
            ("2026-05-05", Status::Blocked),
            ("2026-06-03", Status::Conflict),
            ("2026-07-01", Status::Stale),
            ("2026-10-09", Status::Add),
        ]
    );
    assert_eq!(
        serde_json::to_value(&rows[0].existing).unwrap(),
        json!({ "kind": "HOLIDAY", "name": "창립", "source": "MANUAL" })
    );
    assert_eq!(rows[2].blocks, Some(vec![Block::Closed, Block::Payroll]));
    assert_eq!(
        (rows[4].category, rows[4].name.as_str()),
        (None, "삭제된 날")
    );
}

#[test]
fn classify_matches_ts_bytes() {
    for case in fixture()["classify"].as_array().unwrap() {
        let holidays: Vec<NationalHoliday> = from(&case["holidays"]);
        let marks: Vec<CalendarMarkSource> = from(&case["marks"]);
        let blocks: BTreeMap<String, Vec<Block>> = from(&case["blocks"]);
        let rows = classify_national_holidays(&holidays, &marks, |date| {
            blocks.get(date).cloned().unwrap_or_default()
        });
        assert_eq!(
            serde_json::to_string(&rows).unwrap(),
            case["serialized"].as_str().unwrap()
        );
    }
}
