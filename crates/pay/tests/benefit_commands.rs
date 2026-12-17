use ax_pay::benefits::{
    BenefitDecisionCommand, BenefitPolicyCommand, BenefitRequestCommand, BenefitWithdrawCommand,
};
use serde_json::json;

const REQUEST: &str = "11111111-1111-4111-8111-111111111111";
const POLICY: &str = "22222222-2222-4222-8222-222222222222";

#[test]
fn policy_dates_limit_and_version_pair() {
    let policy = json!({
        "requestId":REQUEST,"id":null,"rowVersion":null,"orgId":null,"code":"WELL-01",
        "name":"건강 지원","limitAmount":300000,"startsOn":"2026-01-01","endsOn":"2026-12-31","active":true
    });
    assert!(BenefitPolicyCommand::parse(&policy).is_ok());
    for (key, value) in [
        ("limitAmount", json!(1.5)),
        ("limitAmount", json!(0)),
        ("limitAmount", json!(1_000_000_001)),
        ("endsOn", json!("2025-12-31")),
        ("startsOn", json!("2026-02-30")),
        ("id", json!(POLICY)),
        ("rowVersion", json!(1)),
        ("cycle", json!(null)),
        ("code", json!("well-01")),
        ("active", json!(1)),
        ("orgId", json!("")),
        ("payrollKind", json!("EXTRA")),
    ] {
        let mut changed = policy.clone();
        changed[key] = value;
        assert!(BenefitPolicyCommand::parse(&changed).is_err(), "{key}");
    }
    let mut update = policy;
    update["id"] = json!(POLICY);
    update["rowVersion"] = json!(1);
    assert!(BenefitPolicyCommand::parse(&update).is_ok());
}

#[test]
fn applicant_cannot_specify_employee_or_organization() {
    let application = json!({"requestId":REQUEST,"policyId":POLICY,"policyVersion":1,"amount":1000,"description":"합성 신청"});
    assert!(BenefitRequestCommand::parse(&application).is_ok());
    for key in ["employeeId", "orgId"] {
        let mut changed = application.clone();
        changed[key] = json!(POLICY);
        assert!(BenefitRequestCommand::parse(&changed).is_err());
    }
}

#[test]
fn each_decision_accepts_only_its_own_fields() {
    let mut decision = json!({"requestId":REQUEST,"rowVersion":1});
    assert!(BenefitWithdrawCommand::parse(&decision).is_ok());
    decision["decision"] = json!("REJECTED");
    decision["reason"] = json!("  ");
    assert!(BenefitDecisionCommand::parse(&decision).is_err());
    decision["reason"] = json!("지원 대상 아님");
    assert!(BenefitDecisionCommand::parse(&decision).is_ok());
    assert!(BenefitWithdrawCommand::parse(&decision).is_err());
    decision["approvedAmount"] = json!(100);
    assert!(BenefitDecisionCommand::parse(&decision).is_err());
    let mut approval = json!({"requestId":REQUEST,"rowVersion":1,"decision":"APPROVED","approvedAmount":1,"payrollMonth":"2026-13"});
    assert!(BenefitDecisionCommand::parse(&approval).is_err());
    approval["payrollMonth"] = json!("2026-12");
    assert!(BenefitDecisionCommand::parse(&approval).is_ok());
}
