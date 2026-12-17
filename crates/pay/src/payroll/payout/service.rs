//! 지급 귀속 조직의 확정분만 사용한다. 합계와 버전은 페이지를 나누기 전에 계산한다.
use super::{PayoutOrganization, PayrollPayout, PayrollPayoutRow, PayrollPayoutTotals, report};
use crate::{
    payroll::{
        RegisterOrg, access::require_manager, amounts::won, input, profile::instant,
        register::register_target,
    },
    policy,
};
use ax_auth::policy::{Field, FieldGrant, for_role};
use ax_finance::{
    journal::journal_number,
    posting::{PayrollPostingLine, lock_finance_month, payroll_posting_amounts},
};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{self, Tx, db_error},
    http::search_params,
    money::Money,
    time::iso_date,
    validate::{Fields, js_number_value},
    write,
};
use ax_rules::{
    day_work::month_end,
    payroll_tax::{PAYABLE_ACCOUNT, whole_won},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use time::{Date, OffsetDateTime};
use uuid::Uuid;

const PAGE_SIZE: usize = 25;
const EXPORT: &str = "payroll.payout.export";

fn salary_export(session: Option<FieldGrant>, current: Option<FieldGrant>) -> bool {
    [session, current]
        .into_iter()
        .all(|grant| grant.is_some_and(|g| g.read && g.export))
}

fn may_export(session: &Actor, actor: &Actor) -> bool {
    let salary = |a: &Actor| {
        for_role(&a.role_code)
            .field_grants
            .get(&Field::Salary)
            .copied()
    };
    salary_export(salary(session), salary(actor))
}

struct Target {
    org_id: String,
    month: String,
}

impl Target {
    fn parse(fields: &mut Fields<'_>) -> Option<Self> {
        Some(Self {
            org_id: fields.uuid("orgId")?,
            month: input::month(fields.string("month")?)?,
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PayrollSource {
    employee_no: String,
    employee_name: String,
    pay_date: String,
    gross: String,
    deductions: String,
    net: String,
    amounts: Option<Vec<SourceLine>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SourceLine {
    kind: String,
    amount: String,
    account_code: Option<String>,
}

#[derive(Deserialize)]
struct Entry {
    id: Uuid,
    code: String,
    debit: String,
    credit: String,
}

struct Record {
    id: Uuid,
    row_version: i32,
    finalized_at: OffsetDateTime,
    snapshot: Json<PayrollSource>,
    sequence: Option<i64>,
    posting_date: Option<Date>,
    posted_at: Option<OffsetDateTime>,
    journal_version: Option<i32>,
    entries: Json<Vec<Entry>>,
}

fn invalid_amount() -> ApiProblem {
    ApiProblem::invalid("급여 지급/공제 합계와 실지급액을 확인하세요.")
}

// TS payrollJournalLines의 signedWon은 부호를 제외한 15자리 원 단위 문자열이다.
fn journal_amount(raw: &str) -> Result<Money, ApiProblem> {
    if !whole_won(raw.strip_prefix('-').unwrap_or(raw), 15) {
        return Err(invalid_amount());
    }
    raw.parse().map_err(|_| invalid_amount())
}

impl Record {
    fn signature(&self) -> Result<Value, ApiProblem> {
        let entries = self
            .entries
            .iter()
            .map(|e| json!([e.id, e.code, e.debit, e.credit]))
            .collect::<Vec<_>>();
        Ok(json!([
            self.id,
            self.row_version,
            instant(self.finalized_at)?,
            self.journal_version,
            self.posted_at.map(instant).transpose()?,
            entries
        ]))
    }

    fn reconcile(self, last_day: &str) -> Result<PayrollPayoutRow, ApiProblem> {
        let s = self.snapshot.0;
        let entries = self.entries.0;
        let payable = if self.posted_at.is_some() {
            let mut sum = 0_i128;
            for entry in entries.iter().filter(|e| e.code == PAYABLE_ACCOUNT) {
                sum += won(&entry.credit)? - won(&entry.debit)?;
            }
            Some(sum.to_string())
        } else {
            None
        };
        // 항목이 있는 경우 TS는 지급 계정 합계의 정수 문자열을 gross 원문과 비교한다.
        // 항목이 없는 이전 명세는 gross와 deductions 자체가 전표의 개별 행이다.
        let (gross, deductions) = if s.amounts.is_some() {
            if s.gross == "-0" || !whole_won(s.gross.strip_prefix('-').unwrap_or(&s.gross), 16) {
                return Err(invalid_amount());
            }
            (
                s.gross.parse::<Money>().map_err(|_| invalid_amount())?,
                s.deductions
                    .parse::<Money>()
                    .map_err(|_| invalid_amount())?,
            )
        } else {
            (journal_amount(&s.gross)?, journal_amount(&s.deductions)?)
        };
        let net = journal_amount(&s.net)?;
        let lines = s
            .amounts
            .map(|amounts| {
                amounts
                    .into_iter()
                    .map(|a| {
                        Ok(PayrollPostingLine {
                            kind: a.kind,
                            amount: journal_amount(&a.amount)?,
                            account_code: a.account_code,
                        })
                    })
                    .collect::<Result<Vec<_>, ApiProblem>>()
            })
            .transpose()?;
        let expected = payroll_posting_amounts(&gross, &deductions, &net, lines.as_deref())?;
        let posting_date = self.posting_date.map(iso_date);
        let reconciliation = if self.posted_at.is_none() {
            "unposted"
        } else if posting_date.as_deref() == Some(last_day)
            && won(&s.gross)? == won(&s.deductions)? + won(&s.net)?
            && expected.len() == entries.len()
            && expected.iter().all(|line| {
                entries.iter().any(|e| {
                    e.code == line.code && e.debit == line.debit && e.credit == line.credit
                })
            })
        {
            "matched"
        } else {
            "mismatch"
        };
        Ok(PayrollPayoutRow {
            employee_no: s.employee_no,
            employee_name: s.employee_name,
            pay_date: s.pay_date,
            gross: s.gross,
            deductions: s.deductions,
            net: s.net,
            journal_no: self.sequence.map(journal_number),
            posting_date,
            ledger_payable: payable,
            reconciliation: reconciliation.to_owned(),
        })
    }
}

struct Snapshot {
    report: PayrollPayout,
    run_ids: Vec<String>,
}

fn reconcile(org: RegisterOrg, month: &str, records: Vec<Record>) -> Result<Snapshot, ApiProblem> {
    let organization = PayoutOrganization {
        id: org.id.to_string(),
        code: org.code,
        name: org.name,
    };
    let end = month_end(&format!("{month}-01"));
    let mut rows = Vec::with_capacity(records.len());
    let mut signature = Vec::with_capacity(records.len());
    let mut run_ids = Vec::with_capacity(records.len());
    let (mut gross, mut deductions, mut net, mut payable, mut unmatched) =
        (0_i128, 0_i128, 0_i128, 0_i128, 0);
    for record in records {
        run_ids.push(record.id.to_string());
        signature.push(record.signature()?);
        let row = record.reconcile(&end)?;
        gross += won(&row.gross)?;
        deductions += won(&row.deductions)?;
        net += won(&row.net)?;
        payable += won(row.ledger_payable.as_deref().unwrap_or("0"))?;
        if row.reconciliation != "matched" {
            unmatched += 1
        }
        rows.push(row);
    }
    let version = command::digest(&json!([organization, month, rows, signature]));
    let totals = PayrollPayoutTotals {
        count: rows.len(),
        gross: gross.to_string(),
        deductions: deductions.to_string(),
        net: net.to_string(),
        ledger_payable: payable.to_string(),
        unmatched,
    };
    Ok(Snapshot {
        report: PayrollPayout {
            organization,
            month: month.to_owned(),
            rows,
            version,
            totals,
            page: 1,
            has_next: false,
            may_download: false,
        },
        run_ids,
    })
}

async fn snapshot(tx: &mut Tx, org: RegisterOrg, month: &str) -> Result<Snapshot, ApiProblem> {
    // 최초 확정 당시 사번과 이름을 쓴다. 전표가 없는 행도 유지하고 분개 순서를 버전에 포함한다.
    let rows = sqlx::query_as!(
        Record,
        r#"SELECT r.id,r.row_version,r.finalized_at AS "finalized_at!",r.snapshot AS "snapshot: Json<PayrollSource>",
                  j.sequence AS "sequence?",j.posting_date AS "posting_date?",j.posted_at AS "posted_at?",j.row_version AS "journal_version?",
                  coalesce((
                      SELECT jsonb_agg(jsonb_build_object('id',e.id,'code',a.code,'debit',e.debit::text,'credit',e.credit::text)
                                       ORDER BY e.ordinal)
                      FROM finance_ledger_entries e JOIN finance_accounts a ON a.id=e.account_id
                      WHERE e.journal_id=j.id
                  ),'[]'::jsonb) AS "entries!: Json<Vec<Entry>>"
           FROM payroll_runs r LEFT JOIN finance_journals j ON j.id=r.id
           WHERE r.org_id=$1 AND r.month=$2 AND r.finalized_at IS NOT NULL
           ORDER BY r.snapshot->>'employeeNo',r.id"#,
        org.id,
        month
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    reconcile(org, month, rows)
}

async fn audit_success(
    tx: &mut Tx,
    actor: &Actor,
    action: &str,
    org_id: String,
    ids: Vec<String>,
) -> Result<(), ApiProblem> {
    let mut event = AuditEvent::new(actor, action, AuditOutcome::Success);
    event.subject_ids.push(org_id);
    event.subject_ids.extend(ids);
    audit::write(tx, event).await
}

impl Snapshot {
    fn page(mut self, page: usize, exportable: bool) -> Self {
        let start = (page - 1) * PAGE_SIZE;
        let report = &mut self.report;
        report.has_next = report.rows.len() > start + PAGE_SIZE;
        report.page = page;
        report.may_download = exportable && report.totals.count > 0 && report.totals.unmatched == 0;
        report.rows = std::mem::take(&mut report.rows)
            .into_iter()
            .skip(start)
            .take(PAGE_SIZE)
            .collect();
        self.run_ids = self
            .run_ids
            .into_iter()
            .skip(start)
            .take(PAGE_SIZE)
            .collect();
        self
    }
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<PayrollPayout, ApiProblem> {
    let params = search_params(query);
    let mut fields = Fields::new(&params);
    let target = Target::parse(&mut fields);
    let page = if let Some(raw) = params.get("page") {
        fields.checked_int("page", js_number_value(Some(raw)), 1., Some(1000.))
    } else {
        Some(1)
    };
    let (target, page) = fields
        .finish(|| Some((target?, page? as usize)))
        .map_err(|_| ApiProblem::invalid("급여 귀속월과 조직을 확인하세요."))?;
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, policy).await?;
    require_manager(session, &actor, false)?;
    let org = register_target(&mut tx, &actor, &target.org_id).await?;
    let page = snapshot(&mut tx, org, &target.month)
        .await?
        .page(page, may_export(session, &actor));
    audit_success(
        &mut tx,
        &actor,
        "payroll.payout.read",
        target.org_id,
        page.run_ids,
    )
    .await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(page.report)
}

fn check_download(report: &PayrollPayout, version: &str) -> Result<(), ApiProblem> {
    if report.version != version {
        return Err(ApiProblem::conflict(
            "급여 지급 대사 내역이 변경되었습니다. 다시 조회하세요.",
            "PAYOUT_CHANGED",
        ));
    }
    if report.totals.count == 0 {
        return Err(ApiProblem::conflict(
            "확정된 급여가 없습니다.",
            "PAYOUT_EMPTY",
        ));
    }
    if report.totals.unmatched > 0 {
        return Err(ApiProblem::conflict(
            "급여 전표 차이를 해결한 뒤 다운로드하세요.",
            "PAYOUT_NOT_RECONCILED",
        ));
    }
    Ok(())
}

pub(super) async fn download(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<(String, Vec<u8>), ApiProblem> {
    let invalid = || ApiProblem::invalid("지급 대사 내역을 먼저 조회하세요.");
    let params = search_params(query);
    let mut fields = Fields::new(&params);
    let target = Target::parse(&mut fields).ok_or_else(invalid)?;
    let version = fields
        .string("version")
        .filter(|v| v.len() == 64 && v.bytes().all(|b| matches!(b,b'a'..=b'f'|b'0'..=b'9')))
        .ok_or_else(invalid)?;
    write::authorized_write(
        pool,
        session,
        policy,
        EXPORT,
        &[],
        |mut tx, actor| async move {
            let result = async {
                require_manager(session, &actor, false)?;
                if !may_export(session, &actor) {
                    return Err(ApiProblem::forbidden("급여 출력 권한을 확인하세요."));
                }
                let org = register_target(&mut tx, &actor, &target.org_id).await?;
                lock_finance_month(&mut tx, &target.month).await?;
                let data = snapshot(&mut tx, org, &target.month).await?;
                check_download(&data.report, version)?;
                let bytes = report::render(&data.report)?;
                audit_success(&mut tx, &actor, EXPORT, target.org_id, data.run_ids).await?;
                Ok((target.month, bytes))
            }
            .await;
            (tx, result)
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use time::macros::{date, datetime};

    fn organization() -> RegisterOrg {
        RegisterOrg {
            id: Uuid::from_bytes([0xaa; 16]),
            code: "A".into(),
            name: "가상 조직".into(),
        }
    }

    fn record() -> Record {
        let snapshot = PayrollSource {
            employee_no: "E1".into(),
            employee_name: "=1+1".into(),
            pay_date: "2026-03-25".into(),
            gross: "1100".into(),
            deductions: "100".into(),
            net: "1000".into(),
            amounts: None,
        };
        let entry = |byte: u8, code: &str, debit: &str, credit: &str| Entry {
            id: Uuid::from_bytes([byte; 16]),
            code: code.into(),
            debit: debit.into(),
            credit: credit.into(),
        };
        Record {
            id: Uuid::from_bytes([0x11; 16]),
            row_version: 2,
            finalized_at: datetime!(2026-03-25 13:01:02.123987 UTC),
            snapshot: Json(snapshot),
            sequence: Some(42),
            posting_date: Some(date!(2026 - 03 - 31)),
            posted_at: Some(datetime!(2026-03-25 13:01:00.987321 UTC)),
            journal_version: Some(3),
            entries: Json(vec![
                entry(0x22, "5100", "1100", "0"),
                entry(0x33, "2200", "0", "1000"),
                entry(0x44, "2300", "0", "100"),
            ]),
        }
    }

    #[test]
    fn salary_read_without_export_is_not_downloadable() {
        let salary = for_role("HR_ADMIN").field_grants[&Field::Salary];
        let limited = FieldGrant {
            export: false,
            ..salary
        };
        assert!(limited.read);
        assert!(salary_export(Some(salary), Some(salary)));
        for (session, current) in [(limited, salary), (salary, limited)] {
            let export = salary_export(Some(session), Some(current));
            assert!(!export);
            let data = reconcile(organization(), "2026-03", vec![record()])
                .unwrap()
                .page(1, export);
            assert_eq!(data.report.rows.len(), 1);
            assert_eq!(data.report.rows[0].reconciliation, "matched");
            assert!(!data.report.may_download);
        }
    }

    #[test]
    fn node_digest_preserves_field_order_ledger_sequence_and_milliseconds() {
        let data = reconcile(organization(), "2026-03", vec![record()])
            .unwrap()
            .page(1, true);
        assert_eq!(
            data.report.version,
            "537327d6b8d224c0e9249e8a648b94c9319ec76c0511d514d490bd46db4d2f77"
        );
        assert!(data.report.may_download);
        assert_eq!(data.report.totals.ledger_payable, "1000");
        let mut other = record();
        other.entries.0.swap(1, 2);
        let changed = reconcile(organization(), "2026-03", vec![other]).unwrap();
        assert_eq!(changed.report.totals.unmatched, 0);
        assert_eq!(
            check_download(&changed.report, &data.report.version)
                .unwrap_err()
                .code,
            "PAYOUT_CHANGED"
        );
        let empty = reconcile(organization(), "2026-03", vec![]).unwrap().report;
        assert_eq!(
            empty.version,
            "0104e15353a4357642a0b0e1c1b6033db873d2908e7adcc0662594ab5bd1a86b"
        );
        assert_eq!(
            check_download(&empty, &empty.version).unwrap_err().code,
            "PAYOUT_EMPTY"
        );
    }

    #[test]
    fn journal_values_are_checked_before_decimal_normalization() {
        let source = |amount: &str, gross: &str| {
            let mut r = record();
            r.snapshot.gross = gross.into();
            r.snapshot.amounts = Some(vec![
                SourceLine {
                    kind: "statutoryDeduction".into(),
                    amount: amount.into(),
                    account_code: None,
                },
                SourceLine {
                    kind: "earning".into(),
                    amount: "1100".into(),
                    account_code: None,
                },
            ]);
            r.reconcile("2026-03-31")
        };
        assert_eq!(source("100", "1100").unwrap().reconciliation, "matched");
        for (amount, gross) in [
            ("0100", "1100"),
            ("+100", "1100"),
            ("100.0", "1100"),
            ("100", "01100"),
            ("100", "+1100"),
        ] {
            let error = source(amount, gross).unwrap_err();
            assert_eq!(error.status, 422);
            assert_eq!(error.code, "VALIDATION");
            assert_eq!(
                error.message,
                "급여 지급/공제 합계와 실지급액을 확인하세요."
            );
        }
        let mut old = record();
        old.snapshot.deductions = "0100".into();
        assert_eq!(old.reconcile("2026-03-31").unwrap_err().status, 422);
        let mut old = record();
        old.snapshot.net = "01000".into();
        assert_eq!(old.reconcile("2026-03-31").unwrap_err().status, 422);
    }

    #[test]
    fn gross_may_sum_to_sixteen_digits_across_valid_lines() {
        let mut r = record();
        r.snapshot.gross = "1000000000000000".into();
        r.snapshot.deductions = "1".into();
        r.snapshot.net = "999999999999999".into();
        r.snapshot.amounts = Some(vec![
            SourceLine {
                kind: "earning".into(),
                amount: "999999999999999".into(),
                account_code: None,
            },
            SourceLine {
                kind: "earning".into(),
                amount: "1".into(),
                account_code: None,
            },
            SourceLine {
                kind: "companyDeduction".into(),
                amount: "1".into(),
                account_code: None,
            },
        ]);
        r.entries.0[0].debit = r.snapshot.gross.clone();
        r.entries.0[1].credit = r.snapshot.net.clone();
        r.entries.0[2].credit = r.snapshot.deductions.clone();
        assert_eq!(r.reconcile("2026-03-31").unwrap().reconciliation, "matched");
    }

    #[test]
    fn duplicate_month_uses_the_last_validated_value() {
        let query = search_params(Some(
            "orgId=11111111-1111-4111-8111-111111111111&month=2026-01&month=2026-03",
        ));
        let target = Target::parse(&mut Fields::new(&query)).unwrap();
        assert_eq!(target.month, "2026-03");
        let query = search_params(Some(
            "orgId=11111111-1111-4111-8111-111111111111&month=2026-01&month=bad",
        ));
        assert!(Target::parse(&mut Fields::new(&query)).is_none());
    }

    #[test]
    fn full_totals_and_version_include_other_pages_and_missing_journals() {
        let records = || {
            (1..=26)
                .map(|n| {
                    let mut r = record();
                    r.id = Uuid::from_u128(n);
                    if n == 26 {
                        r.posted_at = None;
                        r.sequence = None;
                        r.posting_date = None;
                        r.journal_version = None;
                        r.entries.0.clear()
                    }
                    r
                })
                .collect::<Vec<_>>()
        };
        let first = reconcile(organization(), "2026-03", records())
            .unwrap()
            .page(1, true);
        let second = reconcile(organization(), "2026-03", records())
            .unwrap()
            .page(2, true);
        assert_eq!(first.report.rows.len(), 25);
        assert!(first.report.has_next);
        assert!(!first.report.may_download);
        assert_eq!(first.report.version, second.report.version);
        assert_eq!(second.run_ids, vec![Uuid::from_u128(26).to_string()]);
        assert_eq!(second.report.rows[0].reconciliation, "unposted");
        assert_eq!(second.report.rows[0].ledger_payable, None);
        assert_eq!(second.report.totals.unmatched, 1);
        assert_eq!(second.report.totals.net, "26000");
        assert_eq!(second.report.totals.ledger_payable, "25000");
        let mut extra = record();
        extra.entries.0.push(Entry {
            id: Uuid::nil(),
            code: "1010".into(),
            debit: "1".into(),
            credit: "0".into(),
        });
        let report = reconcile(organization(), "2026-03", vec![extra])
            .unwrap()
            .report;
        assert_eq!(report.rows[0].reconciliation, "mismatch");
        assert_eq!(
            check_download(&report, &report.version).unwrap_err().code,
            "PAYOUT_NOT_RECONCILED"
        );
    }
}
