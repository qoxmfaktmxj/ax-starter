use ax_rules::leave_promotion::{
    LeavePromotionAction::*, LeavePromotionRule::*, LeavePromotionStatus::*, *,
};
const FULL: PlanState = PlanState {
    on_time: true,
    minutes: 960,
    remaining_minutes: 960,
};
const PART: PlanState = PlanState {
    minutes: 480,
    ..FULL
};

#[test]
fn annual_and_monthly_windows() {
    for (kind, from, to, rule, start, end, deadline) in [
        (
            "ANNUAL",
            "2026-08-15",
            "2027-08-14",
            Annual,
            "2027-02-15",
            "2027-02-24",
            "2027-06-14",
        ),
        (
            "ANNUAL",
            "2026-01-01",
            "2026-12-31",
            Annual,
            "2026-07-01",
            "2026-07-10",
            "2026-10-31",
        ),
        (
            "ANNUAL",
            "2026-08-31",
            "2027-08-30",
            Annual,
            "2027-02-28",
            "2027-03-09",
            "2027-06-29",
        ),
        (
            "ANNUAL",
            "2027-08-31",
            "2028-08-30",
            Annual,
            "2028-02-29",
            "2028-03-09",
            "2028-06-29",
        ),
        (
            "FIRST_YEAR_MONTHLY",
            "2026-02-01",
            "2026-12-31",
            FirstYear,
            "2026-10-01",
            "2026-10-10",
            "2026-11-30",
        ),
        (
            "FIRST_YEAR_MONTHLY",
            "2026-10-10",
            "2026-12-31",
            FirstYear,
            "2026-10-01",
            "2026-10-10",
            "2026-11-30",
        ),
        (
            "FIRST_YEAR_MONTHLY",
            "2026-11-01",
            "2026-12-31",
            FirstYearLate,
            "2026-12-01",
            "2026-12-05",
            "2026-12-21",
        ),
    ] {
        let s = schedule(kind, from, to);
        assert_eq!(s.rule, rule);
        assert_eq!(s.first_start, start);
        assert_eq!(s.first_end, end);
        assert_eq!(s.second_deadline, deadline);
        assert_eq!(s.expires_on, to);
    }
    assert_eq!(plan_due_on("2027-02-20"), "2027-03-02");
    assert_eq!(second_window_start("2027-03-02", None), "2027-03-03");
    assert_eq!(
        second_window_start("2027-03-02", Some("2027-02-25")),
        "2027-02-25"
    );
}

#[test]
fn valid_first_notice_then_timely_full_plan_or_valid_second_notice() {
    let s = schedule("ANNUAL", "2026-08-15", "2027-08-14");
    let ok = Some(true);
    for (day, first, plan, second, status) in [
        ("2027-02-10", None, None, None, NotStarted),
        ("2027-02-24", None, None, None, NotStarted),
        ("2027-02-25", None, None, None, NotMet),
        ("2027-02-21", ok, None, None, InProgress),
        ("2027-03-01", ok, Some(FULL), None, Met),
        ("2027-03-05", ok, Some(PART), None, InProgress),
        ("2027-03-05", ok, Some(PART), ok, Met),
        ("2027-06-20", ok, None, Some(false), NotMet),
        ("2027-06-15", ok, None, None, NotMet),
        ("2027-03-01", Some(false), Some(FULL), None, NotMet),
    ] {
        assert_eq!(assess(&s, day, first, plan, second), status);
    }
}

#[test]
fn next_action_and_due_date() {
    let s = schedule("ANNUAL", "2026-08-15", "2027-08-14");
    let first = Some("2027-03-02");
    let deadline = Some("2027-06-14");
    for (day, balance, due, plan, second, action, expected) in [
        (
            "2027-01-10",
            960,
            None,
            None,
            false,
            FirstUpcoming,
            Some("2027-02-24"),
        ),
        (
            "2027-02-20",
            960,
            None,
            None,
            false,
            FirstDue,
            Some("2027-02-24"),
        ),
        ("2027-02-25", 960, None, None, false, FirstLate, None),
        ("2027-02-20", 0, None, None, false, NoBalance, None),
        ("2027-02-26", 960, first, None, false, AwaitPlan, first),
        ("2027-03-02", 0, first, None, false, AwaitPlan, first),
        ("2027-03-03", 960, first, None, false, SecondDue, deadline),
        ("2027-06-15", 960, first, None, false, SecondLate, None),
        ("2027-02-26", 960, first, Some(FULL), false, Complete, None),
        (
            "2027-02-26",
            960,
            first,
            Some(PART),
            false,
            SecondDue,
            deadline,
        ),
        ("2027-04-01", 960, first, None, true, Complete, None),
        ("2027-08-15", 960, first, None, false, Expired, None),
    ] {
        assert_eq!(
            next_action(&s, day, balance, due, plan, second),
            (action, expected.map(str::to_owned))
        );
    }
}

#[test]
fn only_timely_plans_reduce_designation() {
    assert_eq!(second_required_minutes(960, None), 960);
    assert_eq!(second_required_minutes(960, Some(PART)), 480);
    assert_eq!(
        second_required_minutes(
            960,
            Some(PlanState {
                on_time: false,
                ..PART
            })
        ),
        960
    );
    assert_eq!(second_required_minutes(240, Some(PART)), 0);
}

#[test]
fn pending_prevents_final_payout() {
    for (used, pending, daily, status, unused_minutes, unused_days, payout_required) in [
        (4800, 0, Some(480), NotMet, 1920, Some(4.0), Some(true)),
        (4800, 0, Some(480), Met, 1920, Some(4.0), Some(false)),
        (6720, 0, Some(480), NotMet, 0, Some(0.0), Some(false)),
        (4320, 480, None, NotMet, 1920, None, None),
        (6420, 0, Some(480), NotMet, 300, Some(0.625), Some(true)),
        (6719, 0, Some(480), NotMet, 1, Some(0.002), Some(true)),
    ] {
        assert_eq!(
            expiry_basis(7200, 480, used, pending, daily, status),
            ExpiryBasis {
                unused_minutes,
                unused_days,
                payout_required
            }
        );
    }
}
