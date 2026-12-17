#![allow(clippy::unwrap_used)]
use ax_pay::payroll::{
    SalaryProration,
    salary_basis::{
        PayrollSalaryBasis, PayrollSalarySegment, monthly_salary_basis, verify_salary_basis,
    },
};
fn segment() -> PayrollSalarySegment {
    PayrollSalarySegment {
        profile_id: "virtual-profile-id".into(),
        row_version: 1,
        monthly_salary: "3200000.00".into(),
        effective_from: "2025-01-01".into(),
        from: "2025-02-10".into(),
        to: "2025-02-28".into(),
    }
}

fn basis(segment: PayrollSalarySegment) -> PayrollSalaryBasis {
    monthly_salary_basis(vec![segment], "2025-02-01", "2025-02-28").unwrap()
}

#[test]
fn prorates_at_month_end_and_ignores_later_revision() {
    for row_version in [1, 2] {
        let current = basis(PayrollSalarySegment {
            row_version,
            ..segment()
        });
        let PayrollSalaryBasis::Available {
            status,
            version,
            suggested_amount,
            ..
        } = current
        else {
            panic!("안분 근거가 필요합니다.")
        };
        assert_eq!(status, "proration");
        assert_eq!(suggested_amount, "2171428");
        assert_eq!(
            version,
            "df295ef2d4978b7eaf96f84d8283600bcf5739aae6c84d07358abf2d36191c3c"
        );
    }
    let invalid = basis(PayrollSalarySegment {
        monthly_salary: "3200000.01".into(),
        ..segment()
    });
    assert!(matches!(invalid, PayrollSalaryBasis::Blocked { .. }));
    assert_eq!(
        verify_salary_basis(invalid, None, None).unwrap_err().code,
        "PAYROLL_BASIS_REQUIRED"
    );
}

#[test]
fn requires_current_reviewed_proration_only_for_partial_month() {
    let current = basis(segment());
    let PayrollSalaryBasis::Available { version, .. } = &current else {
        panic!("안분 근거가 필요합니다.")
    };
    let mut input = SalaryProration {
        version: version.clone(),
        amount: "2171430".into(),
        reference: "안분 검토".into(),
    };
    assert_eq!(
        verify_salary_basis(current.clone(), Some("old"), None)
            .unwrap_err()
            .code,
        "PAYROLL_BASIS_STALE"
    );
    assert_eq!(
        verify_salary_basis(current.clone(), None, None)
            .unwrap_err()
            .code,
        "PAYROLL_PRORATION_REQUIRED"
    );
    let evidence = verify_salary_basis(current.clone(), Some(version), Some(&input)).unwrap();
    assert_eq!(evidence.base_amount, "2171430");
    assert_eq!(evidence.method, "reviewed-proration");
    assert_eq!(evidence.reference.as_deref(), Some("안분 검토"));
    let single = basis(PayrollSalarySegment {
        from: "2025-02-01".into(),
        ..segment()
    });
    let PayrollSalaryBasis::Available { version, .. } = &single else {
        panic!("월 기본급 근거가 필요합니다.")
    };
    input.version = version.clone();
    assert_eq!(
        verify_salary_basis(single.clone(), None, Some(&input))
            .unwrap_err()
            .code,
        "PAYROLL_PRORATION_NOT_APPLICABLE"
    );
    assert_eq!(
        verify_salary_basis(single, None, None).unwrap().method,
        "single"
    );
}
