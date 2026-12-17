//! 입고 청구와 매출채권 수납, 매입채무 지급.
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    http::search_param,
    money::Money,
    rules::{DocumentKind, document_number},
    time::{business_date, iso_date},
    validate::{is_uuid, parse_id, validation_problem},
    version,
    write::RowLock,
};
use ax_rules::attendance::parse_date;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use time::{Date, OffsetDateTime};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    PAGE_SIZE,
    accounts::{self, CASH_CODE, PAYABLE_CODE, RECEIVABLE_CODE},
    authorize,
    dto::page_number,
    inventory::{
        InventoryAccountMapping, InvoiceLineInput, inventory_invoice_lines, lock_inventory,
        validate_inventory_accounts,
    },
    journal::journal_number,
    ledger_command::{FinancePurchaseInvoice, FinanceSettle},
    open_items::{self, NewOpenItem},
    posting::{FinanceLine, PostingDetails, assert_posting_open, create_posted_journal},
    won,
};

pub(crate) fn details(date: &str, description: String) -> Result<PostingDetails, ApiProblem> {
    Ok(PostingDetails {
        id: Uuid::new_v4(),
        posting_date: parse_date(date).ok_or_else(ApiProblem::internal)?,
        description,
    })
}

pub(crate) fn pair(debit: Uuid, credit: Uuid, amount: &str) -> [FinanceLine; 2] {
    [
        FinanceLine {
            account_id: debit.to_string(),
            debit: amount.into(),
            credit: "0".into(),
        },
        FinanceLine {
            account_id: credit.to_string(),
            debit: "0".into(),
            credit: amount.into(),
        },
    ]
}

struct Receipt {
    id: Uuid,
    sequence: i64,
    supplier_id: Uuid,
    supplier: String,
    item_name: String,
    quantity: i32,
    received_at: OffsetDateTime,
    valued_org: Option<Uuid>,
    valued_amount: Option<String>,
    valued_at: Option<OffsetDateTime>,
    accrual: Option<Uuid>,
    variance: Option<Uuid>,
    returned_quantity: i32,
    returned_cost: String,
}

impl Receipt {
    fn billable(&self) -> i32 {
        self.quantity - self.returned_quantity
    }
    fn valuation(&self) -> Result<Option<String>, ApiProblem> {
        self.valued_amount
            .as_ref()
            .map(|amount| Ok((won(amount)? - won(&self.returned_cost)?).to_string()))
            .transpose()
    }
}

// 특정 입고를 청구할 때는 전량 반품 또는 이미 청구한 건도 읽어 각 충돌을 구분한다.
async fn receipt_rows(
    tx: &mut Tx,
    id: Option<Uuid>,
    offset: i64,
) -> Result<Vec<Receipt>, ApiProblem> {
    sqlx::query_as!(
        Receipt,
        r#"SELECT r.id,o.number AS sequence,o.supplier_id,o.supplier,l.name AS item_name,r.quantity,r.received_at,
                  v.org_id AS "valued_org?",m.amount::text AS "valued_amount?",e.created_at AS "valued_at?",
                  v.received_not_billed_account_id AS "accrual?",v.price_variance_account_id AS "variance?",
                  ret.quantity AS "returned_quantity!",ret.cost AS "returned_cost!"
           FROM purchase_receipts r JOIN purchase_orders o ON o.id=r.order_id
           JOIN approval_requests a ON a.id=o.approval_id
           JOIN purchase_lines l ON l.approval_id=o.approval_id AND l.source_line_id=r.source_line_id
           LEFT JOIN inventory_valuation_settings v ON v.org_id=a.org_id
           LEFT JOIN stock_entries e ON e.purchase_receipt_id=r.id
           LEFT JOIN stock_movements s ON s.entry_id=e.id
           LEFT JOIN inventory_valuation_movements m ON m.movement_id=s.id
           LEFT JOIN finance_open_items i ON i.receipt_id=r.id
           CROSS JOIN LATERAL (
               SELECT coalesce(sum(quantity),0)::int AS quantity,coalesce(sum(cost),0)::text AS cost
               FROM purchase_returns WHERE receipt_id=r.id AND invoice_id IS NULL
           ) AS ret
           WHERE r.id=$1 OR ($1::uuid IS NULL AND i.id IS NULL AND r.quantity>ret.quantity)
           ORDER BY r.received_at DESC,r.id LIMIT $2 OFFSET $3"#,
        id,
        PAGE_SIZE + 1,
        offset
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct FinanceReceipt {
    id: Uuid,
    order_number: String,
    supplier: String,
    item_name: String,
    quantity: i32,
    #[schema(format=Date)]
    received_date: String,
    #[schema(pattern = "^(VALUED|WAITING|LEGACY)$")]
    valuation_status: String,
    #[schema(required)]
    valuation_amount: Option<String>,
    #[schema(required,format=Date)]
    valuation_date: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceReceipts {
    rows: Vec<FinanceReceipt>,
    has_next: bool,
}

pub(crate) async fn receipts(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<FinanceReceipts, ApiProblem> {
    let (mut tx, _) = authorize::read(pool, session, false).await?;
    let page = page_number(query)?;
    let records = receipt_rows(&mut tx, None, (page - 1) * PAGE_SIZE).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    let has_next = records.len() > PAGE_SIZE as usize;
    let mut rows = Vec::new();
    for r in records.into_iter().take(PAGE_SIZE as usize) {
        let amount = r.valuation()?;
        let valuation_status = if amount.is_some() {
            "VALUED"
        } else if r.valued_org.is_some() {
            "WAITING"
        } else {
            "LEGACY"
        };
        rows.push(FinanceReceipt {
            id: r.id,
            order_number: document_number(DocumentKind::PurchaseOrder, r.sequence),
            quantity: r.billable(),
            supplier: r.supplier,
            item_name: r.item_name,
            received_date: iso_date(business_date(r.received_at)),
            valuation_status: valuation_status.to_owned(),
            valuation_date: r
                .valued_at
                .filter(|_| amount.is_some())
                .map(|at| iso_date(business_date(at))),
            valuation_amount: amount,
        });
    }
    Ok(FinanceReceipts { rows, has_next })
}

async fn lock_receipt(tx: &mut Tx, id: Uuid) -> Result<Receipt, ApiProblem> {
    let missing = || ApiProblem::not_found("입고 행을 찾을 수 없습니다.");
    let org = sqlx::query_scalar!(
        "SELECT a.org_id FROM purchase_receipts r JOIN purchase_orders o ON o.id=r.order_id
         JOIN approval_requests a ON a.id=o.approval_id WHERE r.id=$1",
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    lock_inventory(tx, org).await?;
    sqlx::query_scalar!(
        "SELECT id FROM purchase_receipts WHERE id=$1 FOR UPDATE",
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    let receipt = receipt_rows(tx, Some(id), 0)
        .await?
        .into_iter()
        .next()
        .ok_or_else(missing)?;
    let existing = sqlx::query_scalar!("SELECT id FROM finance_open_items WHERE receipt_id=$1", id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    if existing.is_some() {
        return Err(ApiProblem::conflict(
            "이미 청구를 등록한 입고 행입니다.",
            "ALREADY_BILLED",
        ));
    }
    Ok(receipt)
}

fn verify_dates(receipt: &Receipt, date: Date) -> Result<(), ApiProblem> {
    if date < business_date(receipt.received_at) {
        return Err(ApiProblem::invalid(
            "매입 청구일은 입고일과 같거나 이후여야 합니다.",
        ));
    }
    if receipt.valued_org.is_some() && receipt.valued_amount.is_none() {
        return Err(ApiProblem::invalid(
            "이 조직의 구매 입고를 재고평가에 먼저 반영하세요.",
        ));
    }
    if receipt.valued_amount.is_some()
        && receipt.valued_at.is_some_and(|at| date < business_date(at))
    {
        return Err(ApiProblem::invalid(
            "매입 청구일은 입고 평가일과 같거나 이후여야 합니다.",
        ));
    }
    Ok(())
}

pub(crate) async fn invoice(
    tx: &mut Tx,
    cmd: &FinancePurchaseInvoice,
) -> Result<Value, ApiProblem> {
    let receipt = lock_receipt(tx, parse_id(&cmd.receipt_id)?).await?;
    let posting = details(&cmd.posting_date, format!("매입 청구 {}", cmd.reference))?;
    verify_dates(&receipt, posting.posting_date)?;
    assert_posting_open(tx, &[posting.posting_date]).await?;
    let ids: Vec<_> = cmd
        .account_id
        .as_deref()
        .map(parse_id)
        .transpose()?
        .into_iter()
        .collect();
    let chart = accounts::locked(tx, &ids, &[PAYABLE_CODE.to_owned()]).await?;
    let credit = chart
        .iter()
        .find(|a| a.code == PAYABLE_CODE && a.active && a.account_type == "LIABILITY")
        .ok_or_else(|| {
            ApiProblem::invalid("매입채무(2100) 계정의 사용 상태와 분류를 확인하세요.")
        })?;
    let billable = receipt.billable();
    if billable <= 0 {
        return Err(ApiProblem::conflict(
            "전량 반품한 입고 행은 청구할 수 없습니다.",
            "ALREADY_RETURNED",
        ));
    }
    let unit_price: Money = cmd.unit_price.parse().map_err(|_| ApiProblem::internal())?;
    let amount = Money::from(billable) * unit_price;
    let lines = if let (Some(net), Some(accrual), Some(variance)) =
        (receipt.valuation()?, receipt.accrual, receipt.variance)
    {
        if cmd.account_id.is_some() {
            return Err(ApiProblem::invalid(
                "평가 입고의 매입 청구는 미청구매입과 가격차이 계정으로 전기합니다.",
            ));
        }
        validate_inventory_accounts(
            tx,
            &InventoryAccountMapping {
                received_not_billed_account_id: Some(accrual),
                price_variance_account_id: Some(variance),
                ..Default::default()
            },
            RowLock::Share,
        )
        .await?;
        inventory_invoice_lines(InvoiceLineInput {
            payable_account_id: credit.id,
            received_not_billed_account_id: accrual,
            price_variance_account_id: variance,
            amount,
            receipt_amount: net.parse().map_err(|_| ApiProblem::internal())?,
        })
    } else {
        let debit = chart
            .iter()
            .find(|a| {
                cmd.account_id
                    .as_ref()
                    .is_some_and(|id| id == &a.id.to_string())
                    && a.active
                    && matches!(a.account_type.as_str(), "ASSET" | "EXPENSE")
                    && !a.is_bank
                    && !matches!(a.code.as_str(), CASH_CODE | RECEIVABLE_CODE)
            })
            .ok_or_else(|| ApiProblem::invalid("매입 청구의 자산 또는 비용 계정을 선택하세요."))?;
        accounts::assert_inventory_accounts_unrestricted(tx, &[debit.id], false).await?;
        pair(debit.id, credit.id, &amount.to_string()).to_vec()
    };
    let posted = create_posted_journal(tx, posting, &lines).await?;
    open_items::insert(
        tx,
        NewOpenItem {
            id: posted.id,
            side: "AP".to_owned(),
            receipt_id: Some(receipt.id),
            party_id: receipt.supplier_id,
            party_name: receipt.supplier,
            reference: cmd.reference.clone(),
            account_id: credit.id,
            amount,
            unit_price: Some(unit_price),
        },
    )
    .await?;
    Ok(json!({"id":posted.id,"number":posted.number,"amount":amount.to_string()}))
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceSettlement {
    id: Uuid,
    amount: String,
    #[schema(format=Date)]
    posting_date: String,
    description: String,
    number: String,
}

pub(crate) async fn history(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<Vec<FinanceSettlement>, ApiProblem> {
    let (mut tx, _) = authorize::read(pool, session, false).await?;
    let id = match search_param(query, "id") {
        Some(id) if is_uuid(&id) => parse_id(&id)?,
        Some(_) => return Err(validation_problem([(vec![], "Invalid UUID".to_owned())])),
        None => {
            return Err(validation_problem([(
                vec![],
                "Invalid input: expected string, received null".to_owned(),
            )]));
        }
    };
    let rows = sqlx::query!(
        r#"SELECT s.id,s.amount::text AS "amount!",j.sequence,j.posting_date::text AS "posting_date!",j.description
           FROM finance_settlements s JOIN finance_journals j ON j.id=s.id
           WHERE s.item_id=$1 ORDER BY j.posting_date DESC,j.sequence DESC"#,
        id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(rows
        .into_iter()
        .map(|r| FinanceSettlement {
            id: r.id,
            amount: r.amount,
            number: journal_number(r.sequence),
            posting_date: r.posting_date,
            description: r.description,
        })
        .collect())
}

pub(crate) async fn settle(tx: &mut Tx, cmd: &FinanceSettle) -> Result<Value, ApiProblem> {
    let id = parse_id(&cmd.base.id)?;
    let item = sqlx::query!(
        r#"SELECT i.row_version,i.account_id,i.side,i.amount::text AS "amount!",i.paid::text AS "paid!",
                  i.credited::text AS "credited!",j.posting_date
           FROM finance_open_items i JOIN finance_journals j ON j.id=i.id WHERE i.id=$1 FOR UPDATE OF i"#,
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::not_found("청구를 찾을 수 없습니다."))?;
    version::check(item.row_version, cmd.base.row_version)?;
    let posting = details(&cmd.posting_date, cmd.description.clone())?;
    if posting.posting_date < item.posting_date {
        return Err(ApiProblem::invalid(
            "수납/지급일은 청구일과 같거나 이후여야 합니다.",
        ));
    }
    let paid = won(&item.paid)? + won(&cmd.amount)?;
    if cmd.amount == "0" || paid + won(&item.credited)? > won(&item.amount)? {
        return Err(ApiProblem::invalid(
            "수납/지급 금액을 0원 초과, 미결 잔액 이하로 입력하세요.",
        ));
    }
    let chart = accounts::locked(tx, &[item.account_id], &[CASH_CODE.to_owned()]).await?;
    let cash = chart
        .iter()
        .find(|a| a.code == CASH_CODE && a.active && a.account_type == "ASSET")
        .ok_or_else(|| {
            ApiProblem::invalid("보통예금(1010) 계정의 사용 상태와 분류를 확인하세요.")
        })?;
    let control = chart
        .iter()
        .find(|a| a.id == item.account_id && a.active)
        .ok_or_else(|| ApiProblem::invalid("청구에 사용한 계정과목의 사용 상태를 확인하세요."))?;
    let (debit, credit) = if item.side == "AR" {
        (cash, control)
    } else {
        (control, cash)
    };
    let posted =
        create_posted_journal(tx, posting, &pair(debit.id, credit.id, &cmd.amount)).await?;
    sqlx::query!(
        "INSERT INTO finance_settlements(id,item_id,amount) VALUES ($1,$2,$3::text::numeric)",
        posted.id,
        id,
        cmd.amount
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    sqlx::query!(
        "UPDATE finance_open_items SET paid=$2::text::numeric,row_version=$3 WHERE id=$1",
        id,
        paid.to_string(),
        version::next(item.row_version)?
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":posted.id,"number":posted.number}))
}
