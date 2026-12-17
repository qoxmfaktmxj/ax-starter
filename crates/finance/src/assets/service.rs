//! 자산, 회계 전표와 명령 결과는 하나의 트랜잭션으로 확정한다.
use super::{authorize, dto::*};
use crate::{
    accounts::{
        self, FinanceAccount, PAYABLE_CODE, assert_inventory_accounts_unrestricted,
        finance_source_accounts,
    },
    dto::hash_input,
    posting::{
        FinanceLine, FinanceSource, PostingDetails, assert_posting_open, create_posted_journal,
        post_finance_source,
    },
    won,
};
use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    command,
    db::{Tx, db_error},
    money::Money,
    time::{app_today, iso_date},
    validate::parse_id,
    write,
};
use ax_rules::{
    assets::{depreciation_date, depreciation_through},
    attendance::parse_date,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use std::collections::HashSet;
use time::Date;
use uuid::Uuid;

pub(super) async fn change(
    pool: &PgPool,
    session: &Actor,
    cmd: AssetCommand,
) -> Result<Value, ApiProblem> {
    let (operation, key, kind) = cmd.metadata();
    let payload = hash_input(&cmd);
    let cmd = &cmd;
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        operation,
        &[],
        |tx, actor| async move {
            if let Err(e) = authorize(session, &actor) {
                return (tx, Err(e));
            }
            let actor = &actor;
            command::run(
                tx,
                actor,
                operation,
                key,
                &payload,
                &[kind],
                |mut tx| async move {
                    let result = apply(&mut tx, actor, cmd).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn apply(tx: &mut Tx, actor: &Actor, cmd: &AssetCommand) -> Result<Value, ApiProblem> {
    match cmd {
        AssetCommand::Class(input) => create_class(tx, input).await,
        AssetCommand::Acquire(input) => acquire(tx, actor, input).await,
        AssetCommand::Depreciate(input) => {
            let asset = lock_asset(tx, &input.asset_id).await?;
            depreciate(tx, actor, &asset, input.expected_period).await
        }
        AssetCommand::Dispose(input) => {
            let asset = lock_asset(tx, &input.asset_id).await?;
            dispose(tx, &asset, input).await
        }
    }
}

fn active_account<'a>(accounts: &'a [FinanceAccount], id: &str) -> Option<&'a FinanceAccount> {
    accounts.iter().find(|a| a.active && a.id.to_string() == id)
}

async fn create_class(tx: &mut Tx, input: &AssetClassInput) -> Result<Value, ApiProblem> {
    let accounts = finance_source_accounts(tx).await?;
    let valid = |id: &str, kind: &str| {
        active_account(&accounts, id).is_some_and(|a| a.account_type == kind)
    };
    if !valid(&input.asset_account, "ASSET")
        || !valid(&input.accumulated_account, "ASSET")
        || input.asset_account == input.accumulated_account
        || !valid(&input.expense_account, "EXPENSE")
    {
        return Err(ApiProblem::invalid(
            "자산, 감가상각비와 상각누계액 계정을 확인하세요.",
        ));
    }
    let id = sqlx::query_scalar!(
        "INSERT INTO asset_classes(code,name,months,asset_account,expense_account,accumulated_account)
         VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id",
        input.code,
        input.name,
        input.months,
        parse_id(&input.asset_account)?,
        parse_id(&input.expense_account)?,
        parse_id(&input.accumulated_account)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::conflict("이미 등록된 자산분류 코드입니다.", "DUPLICATE"))?;
    Ok(json!({"id":id}))
}

async fn acquire(
    tx: &mut Tx,
    actor: &Actor,
    input: &AssetAcquisitionInput,
) -> Result<Value, ApiProblem> {
    let cost = won(&input.cost)?;
    if input.acquired > app_today()
        || input.available < input.acquired
        || cost <= 0
        || won(&input.residual)? > cost
    {
        return Err(ApiProblem::invalid(
            "취득일, 사용 시작일, 취득가액과 잔존가액을 확인하세요.",
        ));
    }
    let category = sqlx::query!(
        "SELECT id,asset_account,accumulated_account,months FROM asset_classes WHERE id=$1 FOR SHARE",
        parse_id(&input.class_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::invalid("자산분류를 확인하세요."))?;
    let accounts = finance_source_accounts(tx).await?;
    let cash = active_account(&accounts, &input.cash_account)
        .filter(|a| {
            a.account_type == "ASSET"
                && a.id != category.asset_account
                && a.id != category.accumulated_account
        })
        .ok_or_else(|| ApiProblem::invalid("지급 자산 계정을 확인하세요."))?;
    let id = Uuid::new_v4();
    let journal = post_finance_source(
        tx,
        actor,
        FinanceSource::AssetAcquisition {
            details: PostingDetails {
                id,
                posting_date: parse_date(&input.acquired).ok_or_else(ApiProblem::internal)?,
                description: format!("{} 취득", input.name),
            },
            amount: input.cost.parse().map_err(|_| ApiProblem::internal())?,
            debit_account_id: category.asset_account,
            credit_account_id: cash.id,
        },
    )
    .await?;
    sqlx::query_scalar!(
        "INSERT INTO fixed_assets(id,code,name,class_id,acquired,available,cost,residual,months,posted,acquisition_journal_id)
         VALUES($1,$2,$3,$4,$5::text::date,$6::text::date,$7::text::numeric,$8::text::numeric,$9,0,$10)
         ON CONFLICT DO NOTHING RETURNING id",
        id,
        input.code,
        input.name,
        category.id,
        input.acquired,
        input.available,
        input.cost,
        input.residual,
        category.months,
        journal.id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::conflict("이미 등록된 자산 코드입니다.", "DUPLICATE"))?;
    Ok(json!({"id":id}))
}

struct FixedAsset {
    id: Uuid,
    class_id: Uuid,
    code: String,
    name: String,
    acquired: Date,
    available: Date,
    cost: i64,
    residual: i64,
    months: i32,
    posted: i32,
}

impl FixedAsset {
    fn accumulated(&self, period: i32) -> i128 {
        depreciation_through(
            i128::from(self.cost),
            i128::from(self.residual),
            self.months,
            period,
        )
    }
}

async fn lock_asset(tx: &mut Tx, asset_id: &str) -> Result<FixedAsset, ApiProblem> {
    let asset = sqlx::query_as!(
        FixedAsset,
        r#"SELECT id,class_id,code,name,acquired,available,cost::bigint AS "cost!",residual::bigint AS "residual!",months,posted
           FROM fixed_assets WHERE id=$1 FOR UPDATE"#,
        parse_id(asset_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::not_found("자산을 찾을 수 없습니다."))?;
    let disposed = sqlx::query_scalar!(
        "SELECT asset_id FROM asset_disposals WHERE asset_id=$1",
        asset.id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if disposed.is_some() {
        return Err(ApiProblem::conflict(
            "이미 처분한 자산입니다.",
            "ASSET_DISPOSED",
        ));
    }
    Ok(asset)
}

async fn depreciate(
    tx: &mut Tx,
    actor: &Actor,
    asset: &FixedAsset,
    expected: i32,
) -> Result<Value, ApiProblem> {
    let period = asset.posted + 1;
    if expected != period || period > asset.months {
        return Err(ApiProblem::conflict(
            "상각 회차가 바뀌었습니다. 다시 조회하세요.",
            "CONFLICT",
        ));
    }
    let date = depreciation_date(asset.available, period);
    if date > app_today() {
        return Err(ApiProblem::invalid(
            "상각 예정일에 도달한 회차만 전기할 수 있습니다.",
        ));
    }
    let date = parse_date(&date).ok_or_else(ApiProblem::internal)?;
    let amount = asset.accumulated(period) - asset.accumulated(asset.posted);
    let category = sqlx::query!(
        "SELECT expense_account,accumulated_account FROM asset_classes WHERE id=$1",
        asset.class_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let id = Uuid::new_v4();
    // 상각액이 0이면 회차만 기록한다. 마감 기간 검사는 이때도 필요하다.
    assert_posting_open(tx, &[date]).await?;
    let journal_id = if amount == 0 {
        None
    } else {
        let posted = post_finance_source(
            tx,
            actor,
            FinanceSource::AssetDepreciation {
                details: PostingDetails {
                    id,
                    posting_date: date,
                    description: format!("{} 감가상각 {}", asset.name, period),
                },
                amount: Money::from(i64::try_from(amount).map_err(|_| ApiProblem::internal())?),
                debit_account_id: category.expense_account,
                credit_account_id: category.accumulated_account,
            },
        )
        .await?;
        Some(posted.id)
    };
    sqlx::query!(
        "INSERT INTO asset_charges(id,asset_id,period,date,amount,journal_id)
        VALUES($1,$2,$3,$4,$5::text::numeric,$6)",
        id,
        asset.id,
        period,
        date,
        amount.to_string(),
        journal_id
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    sqlx::query!(
        "UPDATE fixed_assets SET posted=$2 WHERE id=$1",
        asset.id,
        period
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":id}))
}

async fn dispose(
    tx: &mut Tx,
    asset: &FixedAsset,
    input: &AssetDisposalInput,
) -> Result<Value, ApiProblem> {
    if asset.posted != input.expected_posted {
        return Err(ApiProblem::conflict(
            "상각 회차가 바뀌었습니다. 다시 조회하세요.",
            "VERSION_CONFLICT",
        ));
    }
    let latest = if asset.posted == 0 {
        iso_date(asset.acquired)
    } else {
        depreciation_date(asset.available, asset.posted)
    };
    if input.date < latest || input.date > app_today() {
        return Err(ApiProblem::invalid(
            "처분일은 취득일 및 마지막 상각일 이후부터 오늘까지 입력하세요.",
        ));
    }
    if asset.posted < asset.months
        && depreciation_date(asset.available, asset.posted + 1) <= input.date
    {
        return Err(ApiProblem::invalid(
            "처분일까지 도래한 월말 상각을 먼저 전기하세요.",
        ));
    }
    let proceeds = won(&input.proceeds)?;
    let vat = won(input.vat_amount.as_deref().unwrap_or("0"))?;
    let deposit = proceeds + vat;
    let vat_account = input.vat_account.as_ref().and_then(|v| v.as_deref());
    let sale = input.kind == "SALE";
    if (vat > 0) != vat_account.is_some() || (!sale && vat != 0) || deposit.to_string().len() > 16 {
        return Err(ApiProblem::invalid(
            "매각 부가세와 부채 계정, 총 입금액을 확인하세요.",
        ));
    }
    if sale != (proceeds > 0) || sale != input.bank_account.is_some() {
        return Err(ApiProblem::invalid(
            "매각 대금과 입금 계정을 확인하세요. 폐기 대금은 0원입니다.",
        ));
    }
    let accumulated = asset.accumulated(asset.posted);
    let carrying_value = i128::from(asset.cost) - accumulated;
    let gain_loss = proceeds - carrying_value;
    if (gain_loss != 0) != input.gain_loss_account.is_some() {
        return Err(ApiProblem::invalid(
            "처분손익에 해당하는 계정을 선택하세요.",
        ));
    }
    let date = parse_date(&input.date).ok_or_else(ApiProblem::internal)?;
    assert_posting_open(tx, &[date]).await?;
    let category = sqlx::query!(
        "SELECT asset_account,accumulated_account FROM asset_classes WHERE id=$1",
        asset.class_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let asset_account = category.asset_account.to_string();
    let accumulated_account = category.accumulated_account.to_string();
    let bank = input.bank_account.as_deref();
    let gain = input.gain_loss_account.as_deref();
    let ids = [
        Some(asset_account.as_str()),
        Some(accumulated_account.as_str()),
        bank,
        gain,
        vat_account,
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>();
    if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err(ApiProblem::invalid("처분 계정은 서로 달라야 합니다."));
    }
    let ids = ids
        .into_iter()
        .map(parse_id)
        .collect::<Result<Vec<_>, _>>()?;
    let accounts = accounts::locked(tx, &ids, &[]).await?;
    assert_inventory_accounts_unrestricted(tx, &ids, false).await?;
    let account = |id: &str| active_account(&accounts, id);
    let expected_kind = if gain_loss > 0 { "INCOME" } else { "EXPENSE" };
    if account(&asset_account).is_none_or(|a| a.account_type != "ASSET")
        || account(&accumulated_account).is_none_or(|a| a.account_type != "ASSET")
        || bank.is_some_and(|id| account(id).is_none_or(|a| !a.is_bank))
        || vat_account.is_some_and(|id| {
            account(id).is_none_or(|a| a.account_type != "LIABILITY" || a.code == PAYABLE_CODE)
        })
        || gain.is_some_and(|id| account(id).is_none_or(|a| a.account_type != expected_kind))
    {
        return Err(ApiProblem::invalid(
            "처분 계정의 분류와 사용 상태를 확인하세요.",
        ));
    }

    let line = |account_id: &str, debit: i128, credit: i128| FinanceLine {
        account_id: account_id.to_owned(),
        debit: debit.to_string(),
        credit: credit.to_string(),
    };
    let mut lines = vec![line(&asset_account, 0, i128::from(asset.cost))];
    if accumulated != 0 {
        lines.push(line(&accumulated_account, accumulated, 0))
    }
    if let Some(id) = bank {
        lines.push(line(id, deposit, 0))
    }
    if let Some(id) = gain {
        lines.push(line(id, (-gain_loss).max(0), gain_loss.max(0)))
    }
    if let Some(id) = vat_account {
        lines.push(line(id, 0, vat))
    }
    let description = format!(
        "{} / {}",
        asset.code,
        if sale {
            "고정자산 매각"
        } else {
            "고정자산 폐기"
        }
    );
    let journal = create_posted_journal(
        tx,
        PostingDetails {
            id: Uuid::new_v4(),
            posting_date: date,
            description,
        },
        &lines,
    )
    .await?;
    sqlx::query!(
        "INSERT INTO asset_disposals(asset_id,date,kind,proceeds,vat_amount,carrying_value,gain_loss,reference,journal_id)
         VALUES($1,$2,$3,$4::text::numeric,$5::text::numeric,$6::text::numeric,$7::text::numeric,$8,$9)",
        asset.id,
        date,
        input.kind,
        input.proceeds,
        vat.to_string(),
        carrying_value.to_string(),
        gain_loss.to_string(),
        input.reference,
        journal.id
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":asset.id,"journalId":journal.id}))
}
