//! `packages/server/sales/tax-invoices.ts`. 국세청 전송 없이 보관하는 로컬 매출 세금계산서 원장.
//! 같은 청구의 세금계산서 변경은 청구 행 잠금으로 직렬화한다.
use crate::{
    access::{SalesOrganization, permitted_org, select_org},
    service::read_tx,
    tax_dto::{Buyer, TaxAction, TaxCommand, TaxQuery},
};
use ax_auth::policy::permissions_for_role;
use ax_finance::posting::assert_posting_open;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    command,
    db::{Tx, db_error},
    rules::{DocumentKind, document_number},
    time::iso_date,
    validate::parse_id,
    version, write,
};
use ax_rules::{
    attendance::parse_date,
    sales_tax_invoice::{
        Amendment, TaxInvoiceChain, plan_tax_invoice_amendment, tax_invoice_chain_within,
        tax_invoice_reconciliation, tax_invoice_vat,
    },
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use time::Date;
use utoipa::ToSchema;
use uuid::Uuid;

fn missing() -> ApiProblem {
    ApiProblem::not_found("청구 또는 세금계산서를 찾을 수 없습니다.")
}

fn version_conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "VERSION_CONFLICT")
}

fn won(text: &str) -> Result<i128, ApiProblem> {
    text.parse().map_err(|_| ApiProblem::internal())
}

const PAGE: i64 = 30;

// ---------- 조회 ----------

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaxInvoiceBuyer {
    registration_no: String,
    name: String,
    representative: String,
    address: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SalesTaxInvoice {
    id: Uuid,
    number: String,
    invoice_id: Uuid,
    #[schema(required = true)]
    original_id: Option<Uuid>,
    #[schema(required = true)]
    original_number: Option<String>,
    #[schema(required = true, format = Date)]
    original_issue_date: Option<String>,
    #[schema(
        required = true,
        pattern = "^(RETURN|CONTRACT_CANCEL|PRICE_CHANGE|ERROR_CORRECTION)$"
    )]
    reason: Option<String>,
    #[schema(required = true)]
    credit_id: Option<Uuid>,
    #[schema(pattern = "^(DRAFT|ISSUED|TRANSMITTED|CANCELLED)$")]
    status: String,
    #[schema(format = Date)]
    issue_date: String,
    supply_amount: String,
    vat_amount: String,
    total_amount: String,
    buyer: TaxInvoiceBuyer,
    approval_no: String,
    row_version: i32,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SalesTaxInvoiceRow {
    invoice_id: Uuid,
    invoice_number: String,
    customer_name: String,
    #[schema(format = Date)]
    invoice_date: String,
    invoice_supply: String,
    credited_supply: String,
    expected_supply: String,
    expected_vat: String,
    issued_supply: String,
    issued_vat: String,
    draft_count: i32,
    supply_difference: String,
    vat_difference: String,
    #[schema(pattern = "^(MATCHED|MISSING|MISMATCH)$")]
    status: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TaxInvoiceCredit {
    id: Uuid,
    invoice_id: Uuid,
    amount: String,
    #[schema(format = Date)]
    posting_date: String,
    #[schema(required = true)]
    linked_tax_invoice_id: Option<Uuid>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SalesTaxInvoiceWorkspace {
    #[schema(required = true, format = Uuid)]
    org_id: Option<String>,
    organizations: Vec<SalesOrganization>,
    invoices: Vec<SalesTaxInvoiceRow>,
    tax_invoices: Vec<SalesTaxInvoice>,
    credits: Vec<TaxInvoiceCredit>,
    has_next: bool,
}

struct TaxRow {
    id: Uuid,
    invoice_id: Uuid,
    original_id: Option<Uuid>,
    status: String,
    issue_date: Date,
    buyer_registration_no: String,
    buyer_name: String,
    buyer_representative: String,
    buyer_address: String,
    approval_no: String,
    row_version: i32,
}

pub(crate) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<SalesTaxInvoiceWorkspace, ApiProblem> {
    let mut tx = read_tx(pool, true).await?;
    let current = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    write::require_grant(session, &current, Permission::SalesManage)?;
    let query = TaxQuery::parse(query)?;
    let selection =
        select_org(&mut tx, session, &current, query.org_id.as_deref(), missing).await?;
    let mut result = SalesTaxInvoiceWorkspace {
        org_id: selection.org_id,
        organizations: selection.organizations,
        invoices: vec![],
        tax_invoices: vec![],
        credits: vec![],
        has_next: false,
    };
    let Some(raw_org) = result.org_id.as_deref() else {
        return Ok(result);
    };
    let org_id = parse_id(raw_org)?;
    // 청구 공급가액과 반품 크레딧으로 계산한 기대값을 발행분 합계와 비교한다.
    let rows = sqlx::query!(
        r#"WITH credit_sums AS (
             SELECT invoice_id,sum(amount) AS supply,sum(floor(amount/10)) AS vat
             FROM finance_customer_credits GROUP BY invoice_id),
           tax_sums AS (
             SELECT invoice_id,
               coalesce(sum(supply_amount) FILTER (WHERE status IN ('ISSUED','TRANSMITTED')),0) AS supply,
               coalesce(sum(vat_amount) FILTER (WHERE status IN ('ISSUED','TRANSMITTED')),0) AS vat,
               (count(*) FILTER (WHERE status='DRAFT'))::int AS drafts
             FROM sales_tax_invoices GROUP BY invoice_id)
           SELECT d.id,d.number,d.customer_name,d.total::text AS "total!",j.posting_date,
             (coalesce(t.supply,0))::text AS "issued_supply!",(coalesce(t.vat,0))::text AS "issued_vat!",
             coalesce(t.drafts,0) AS "drafts!"
           FROM sales_documents d JOIN finance_journals j ON j.id=d.id
           LEFT JOIN credit_sums c ON c.invoice_id=d.id
           LEFT JOIN tax_sums t ON t.invoice_id=d.id
           WHERE d.org_id=$1 AND d.kind='invoice'
             AND (NOT $2::bool OR (coalesce(t.supply,0) <> d.total - coalesce(c.supply,0)
               OR coalesce(t.vat,0) <> floor(d.total/10) - coalesce(c.vat,0)))
           ORDER BY d.number DESC LIMIT $3 OFFSET $4"#,
        org_id,
        query.mismatch,
        PAGE + 1,
        (query.page - 1) * PAGE
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    result.has_next = i64::try_from(rows.len()).unwrap_or(i64::MAX) > PAGE;
    let rows: Vec<_> = rows.into_iter().take(30).collect();
    if rows.is_empty() {
        return Ok(result);
    }
    let ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let credits = sqlx::query!(
        r#"SELECT c.id,c.invoice_id AS "invoice_id!",c.amount::text AS "amount!",j.posting_date,
             linked.id AS "linked?"
           FROM finance_customer_credits c JOIN finance_journals j ON j.id=c.id
           LEFT JOIN sales_tax_invoices linked ON linked.credit_id=c.id AND linked.status<>'CANCELLED'
           WHERE c.invoice_id=ANY($1) ORDER BY j.sequence"#,
        &ids
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let taxes = sqlx::query!(
        r#"SELECT t.id,t.number,t.invoice_id,t.original_id,t.reason,t.credit_id,t.status,t.issue_date,
             t.supply_amount::text AS "supply_amount!",t.vat_amount::text AS "vat_amount!",
             t.total_amount::text AS "total_amount!",t.buyer_registration_no,t.buyer_name,
             t.buyer_representative,t.buyer_address,t.approval_no,t.row_version,
             o.number AS "original_number?",o.issue_date AS "original_issue_date?"
           FROM sales_tax_invoices t LEFT JOIN sales_tax_invoices o ON o.id=t.original_id
           WHERE t.org_id=$1 AND t.invoice_id=ANY($2) ORDER BY t.number"#,
        org_id,
        &ids
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    for row in rows {
        let amounts = credits
            .iter()
            .filter(|c| c.invoice_id == row.id)
            .map(|c| won(&c.amount))
            .collect::<Result<Vec<_>, _>>()?;
        let supply = won(&row.total)?;
        let r = tax_invoice_reconciliation(
            supply,
            &amounts,
            TaxInvoiceChain {
                supply: won(&row.issued_supply)?,
                vat: won(&row.issued_vat)?,
            },
        );
        result.invoices.push(SalesTaxInvoiceRow {
            invoice_id: row.id,
            invoice_number: document_number(DocumentKind::SalesInvoice, row.number),
            customer_name: row.customer_name,
            invoice_date: iso_date(row.posting_date),
            invoice_supply: row.total,
            credited_supply: (supply - r.expected_supply).to_string(),
            expected_supply: r.expected_supply.to_string(),
            expected_vat: r.expected_vat.to_string(),
            issued_supply: row.issued_supply,
            issued_vat: row.issued_vat,
            draft_count: row.drafts,
            supply_difference: r.supply_difference.to_string(),
            vat_difference: r.vat_difference.to_string(),
            status: r.status.to_owned(),
        });
    }
    result.tax_invoices = taxes
        .into_iter()
        .map(|t| SalesTaxInvoice {
            id: t.id,
            number: document_number(DocumentKind::TaxInvoice, t.number),
            invoice_id: t.invoice_id,
            original_id: t.original_id,
            original_number: t
                .original_number
                .map(|n| document_number(DocumentKind::TaxInvoice, n)),
            original_issue_date: t.original_issue_date.map(iso_date),
            reason: t.reason,
            credit_id: t.credit_id,
            status: t.status,
            issue_date: iso_date(t.issue_date),
            supply_amount: t.supply_amount,
            vat_amount: t.vat_amount,
            total_amount: t.total_amount,
            buyer: TaxInvoiceBuyer {
                registration_no: t.buyer_registration_no,
                name: t.buyer_name,
                representative: t.buyer_representative,
                address: t.buyer_address,
            },
            approval_no: t.approval_no,
            row_version: t.row_version,
        })
        .collect();
    result.credits = credits
        .into_iter()
        .map(|c| TaxInvoiceCredit {
            id: c.id,
            invoice_id: c.invoice_id,
            amount: c.amount,
            posting_date: iso_date(c.posting_date),
            linked_tax_invoice_id: c.linked,
        })
        .collect();
    Ok(result)
}

// ---------- 명령 ----------

struct InvoiceDoc {
    id: Uuid,
    total: String,
}

async fn lock_invoice(tx: &mut Tx, org: Uuid, id: Uuid) -> Result<InvoiceDoc, ApiProblem> {
    sqlx::query_as!(
        InvoiceDoc,
        r#"SELECT id,total::text AS "total!" FROM sales_documents
           WHERE org_id=$1 AND id=$2 AND kind='invoice' FOR UPDATE"#,
        org,
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)
}

async fn find_tax(tx: &mut Tx, org: Uuid, id: Uuid) -> Result<TaxRow, ApiProblem> {
    sqlx::query_as!(
        TaxRow,
        r#"SELECT id,invoice_id,original_id,status,issue_date,buyer_registration_no,buyer_name,
             buyer_representative,buyer_address,approval_no,row_version
           FROM sales_tax_invoices WHERE org_id=$1 AND id=$2"#,
        org,
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)
}

struct Chain {
    supply: i128,
    vat: i128,
    count: i32,
}

async fn chain_of(tx: &mut Tx, original: Uuid, except: Option<Uuid>) -> Result<Chain, ApiProblem> {
    let row = sqlx::query!(
        r#"SELECT coalesce(sum(supply_amount),0)::text AS "supply!",coalesce(sum(vat_amount),0)::text AS "vat!",
             count(*)::int AS "count!"
           FROM sales_tax_invoices
           WHERE (id=$1 OR original_id=$1) AND status<>'CANCELLED' AND ($2::uuid IS NULL OR id<>$2)"#,
        original,
        except
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(Chain {
        supply: won(&row.supply)?,
        vat: won(&row.vat)?,
        count: row.count,
    })
}

fn date(text: &str) -> Result<Date, ApiProblem> {
    parse_date(text).ok_or_else(ApiProblem::internal)
}

fn changed(action: &TaxAction) -> &'static [&'static str] {
    match action {
        TaxAction::Create { .. } => &[
            "invoiceId",
            "issueDate",
            "supplyAmount",
            "vatAmount",
            "buyer",
        ],
        TaxAction::Amend { .. } => &[
            "originalId",
            "reason",
            "creditId",
            "issueDate",
            "supplyAmount",
            "vatAmount",
            "buyer",
        ],
        TaxAction::Issue { .. } | TaxAction::Cancel { .. } => &["status", "rowVersion"],
        TaxAction::Transmit { .. } => &["status", "approvalNo", "rowVersion"],
    }
}

pub(crate) async fn apply_command(
    pool: &PgPool,
    session: &Actor,
    input: TaxCommand,
) -> Result<Value, ApiProblem> {
    let operation = format!("sales.taxInvoice.{}", input.name());
    let op = operation.as_str();
    let payload = input.hash_input();
    let input = &input;
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        op,
        &[],
        |tx, actor| async move {
            if let Err(e) = write::require_grant(session, &actor, Permission::SalesManage) {
                return (tx, Err(e));
            }
            if !permitted_org(session, &actor, &input.org_id) {
                return (tx, Err(missing()));
            }
            let actor = &actor;
            command::run(
                tx,
                actor,
                op,
                &input.request_id,
                &payload,
                changed(&input.action),
                |mut tx| async move {
                    let result = apply(&mut tx, actor, input).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

struct NewTax<'a> {
    invoice_id: Uuid,
    original_id: Option<Uuid>,
    reason: Option<&'a str>,
    credit_id: Option<Uuid>,
    issue_date: Date,
    supply: i128,
    vat: i128,
    buyer: &'a Buyer,
}

async fn insert_tax(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    row: NewTax<'_>,
) -> Result<Value, ApiProblem> {
    let saved = sqlx::query!(
        "INSERT INTO sales_tax_invoices(org_id,created_by,invoice_id,original_id,reason,credit_id,issue_date,
           supply_amount,vat_amount,total_amount,buyer_registration_no,buyer_name,buyer_representative,buyer_address)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::text::numeric,$9::text::numeric,$10::text::numeric,$11,$12,$13,$14)
         RETURNING id,number",
        org,
        actor.actor_id,
        row.invoice_id,
        row.original_id,
        row.reason,
        row.credit_id,
        row.issue_date,
        row.supply.to_string(),
        row.vat.to_string(),
        (row.supply + row.vat).to_string(),
        row.buyer.registration_no,
        row.buyer.name,
        row.buyer.representative,
        row.buyer.address
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":saved.id,"number":document_number(DocumentKind::TaxInvoice, saved.number)}))
}

fn buyer_of(row: &TaxRow) -> Buyer {
    Buyer {
        registration_no: row.buyer_registration_no.clone(),
        name: row.buyer_name.clone(),
        representative: row.buyer_representative.clone(),
        address: row.buyer_address.clone(),
    }
}

async fn apply(tx: &mut Tx, actor: &Actor, input: &TaxCommand) -> Result<Value, ApiProblem> {
    let org = parse_id(&input.org_id)?;
    match &input.action {
        TaxAction::Create {
            invoice_id,
            issue_date,
            buyer,
        } => {
            let invoice = lock_invoice(tx, org, parse_id(invoice_id)?).await?;
            let issue_date = date(issue_date)?;
            assert_posting_open(tx, &[issue_date]).await?;
            let current = sqlx::query_scalar!(
                "SELECT id FROM sales_tax_invoices
                 WHERE invoice_id=$1 AND original_id IS NULL AND status<>'CANCELLED' LIMIT 1",
                invoice.id
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            if current.is_some() {
                return Err(version_conflict(
                    "이 청구에는 이미 유효한 세금계산서가 있습니다.",
                ));
            }
            let supply = won(&invoice.total)?;
            insert_tax(
                tx,
                actor,
                org,
                NewTax {
                    invoice_id: invoice.id,
                    original_id: None,
                    reason: None,
                    credit_id: None,
                    issue_date,
                    supply,
                    vat: tax_invoice_vat(supply),
                    buyer,
                },
            )
            .await
        }
        TaxAction::Amend {
            original_id,
            reason,
            issue_date,
            credit_id,
            supply_amount,
            buyer,
        } => {
            let found = find_tax(tx, org, parse_id(original_id)?).await?;
            let invoice = lock_invoice(tx, org, found.invoice_id).await?;
            let original = find_tax(tx, org, found.id).await?;
            if original.original_id.is_some() {
                return Err(missing());
            }
            if original.status != "ISSUED" && original.status != "TRANSMITTED" {
                return Err(version_conflict(
                    "발행한 원 세금계산서에만 수정세금계산서를 작성할 수 있습니다.",
                ));
            }
            let original_date = iso_date(original.issue_date);
            let issue = if *reason == "ERROR_CORRECTION" {
                original_date.clone()
            } else {
                issue_date.clone().unwrap_or_default()
            };
            if issue < original_date {
                return Err(ApiProblem::invalid(
                    "수정 작성일자는 당초 작성일자 이후여야 합니다.",
                ));
            }
            let issue = date(&issue)?;
            assert_posting_open(tx, &[issue]).await?;
            let credit = match (*reason, credit_id) {
                ("RETURN", Some(credit_id)) => {
                    let credit = sqlx::query!(
                        r#"SELECT c.amount::text AS "amount!",t.id AS "linked?"
                           FROM finance_customer_credits c
                           LEFT JOIN sales_tax_invoices t ON t.credit_id=c.id AND t.status<>'CANCELLED'
                           WHERE c.id=$1 AND c.invoice_id=$2"#,
                        parse_id(credit_id)?,
                        invoice.id
                    )
                    .fetch_optional(&mut **tx)
                    .await
                    .map_err(|e| db_error(&e))?
                    .ok_or_else(missing)?;
                    if credit.linked.is_some() {
                        return Err(version_conflict(
                            "이미 수정세금계산서에 연결된 크레딧입니다.",
                        ));
                    }
                    Some(won(&credit.amount)?)
                }
                _ => None,
            };
            let chain = chain_of(tx, original.id, None).await?;
            let amendment = match *reason {
                "RETURN" => Amendment::Return(credit),
                "PRICE_CHANGE" => {
                    Amendment::PriceChange(supply_amount.as_deref().map(won).transpose()?)
                }
                "CONTRACT_CANCEL" => Amendment::ContractCancel,
                _ => Amendment::ErrorCorrection,
            };
            let plan = plan_tax_invoice_amendment(
                TaxInvoiceChain {
                    supply: chain.supply,
                    vat: chain.vat,
                },
                won(&invoice.total)?,
                amendment,
            )
            .map_err(ApiProblem::invalid)?;
            let credit_id = match *reason {
                "RETURN" => credit_id.as_deref().map(parse_id).transpose()?,
                _ => None,
            };
            let kept = buyer_of(&original);
            let mut last = None;
            for planned in plan {
                let buyer = match (planned.corrected, buyer) {
                    (true, Some(buyer)) => buyer,
                    _ => &kept,
                };
                last = Some(
                    insert_tax(
                        tx,
                        actor,
                        org,
                        NewTax {
                            invoice_id: invoice.id,
                            original_id: Some(original.id),
                            reason: Some(*reason),
                            credit_id,
                            issue_date: issue,
                            supply: planned.supply,
                            vat: planned.vat,
                            buyer,
                        },
                    )
                    .await?,
                );
            }
            last.ok_or_else(|| ApiProblem::invalid("작성할 수정세금계산서가 없습니다."))
        }
        TaxAction::Issue { id, row_version }
        | TaxAction::Transmit {
            id, row_version, ..
        }
        | TaxAction::Cancel { id, row_version } => {
            let found = find_tax(tx, org, parse_id(id)?).await?;
            let invoice = lock_invoice(tx, org, found.invoice_id).await?;
            let row = find_tax(tx, org, found.id).await?;
            version::check(row.row_version, *row_version)?;
            let (status, approval_no) = match &input.action {
                TaxAction::Issue { .. } => {
                    if row.status != "DRAFT" {
                        return Err(version::conflict());
                    }
                    assert_posting_open(tx, &[row.issue_date]).await?;
                    ("ISSUED", row.approval_no.clone())
                }
                // 실제 국세청 전송은 하지 않는다. 담당자가 확인한 결과와 승인번호만 기록한다.
                TaxAction::Transmit { approval_no, .. } => {
                    if row.status != "ISSUED" {
                        return Err(version::conflict());
                    }
                    ("TRANSMITTED", approval_no.clone())
                }
                _ => {
                    if row.status == "TRANSMITTED" {
                        return Err(version_conflict(
                            "국세청 전송을 완료한 세금계산서는 취소할 수 없습니다. 수정세금계산서를 작성하세요.",
                        ));
                    }
                    if row.status == "CANCELLED" {
                        return Err(version::conflict());
                    }
                    assert_posting_open(tx, &[row.issue_date]).await?;
                    let rest =
                        chain_of(tx, row.original_id.unwrap_or(row.id), Some(row.id)).await?;
                    if row.original_id.is_none() && rest.count > 0 {
                        return Err(version_conflict("연결된 수정세금계산서를 먼저 취소하세요."));
                    }
                    if row.original_id.is_some()
                        && !tax_invoice_chain_within(
                            TaxInvoiceChain {
                                supply: rest.supply,
                                vat: rest.vat,
                            },
                            won(&invoice.total)?,
                        )
                    {
                        return Err(ApiProblem::invalid(
                            "취소 후 공급가액은 0원 이상, 청구 공급가액 이하여야 합니다.",
                        ));
                    }
                    ("CANCELLED", row.approval_no.clone())
                }
            };
            let saved = sqlx::query!(
                "UPDATE sales_tax_invoices SET status=$2,approval_no=$3,row_version=$4 WHERE id=$1 RETURNING id,number",
                row.id,
                status,
                approval_no,
                version::next(row.row_version)?
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            Ok(
                json!({"id":saved.id,"number":document_number(DocumentKind::TaxInvoice, saved.number)}),
            )
        }
    }
}
