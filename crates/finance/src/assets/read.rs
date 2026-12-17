//! TS assetView와 같이 자산분류와 자산의 원본 계정, 처분 전표번호까지 조회한다.
use super::{authorize, dto::*};
use crate::{accounts::finance_source_accounts, journal::journal_number, won};
use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{self, db_error},
    time::{app_today, iso_date},
    write,
};
use ax_rules::assets::{depreciation_date, depreciation_through};
use sqlx::PgPool;
use std::collections::HashMap;

pub(super) async fn view(
    pool: &PgPool,
    session: &Actor,
    page: i64,
) -> Result<AssetView, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    authorize(session, &actor)?;
    let classes = sqlx::query_as!(
        AssetClass,
        "SELECT id,code,name,months,asset_account,expense_account,accumulated_account FROM asset_classes ORDER BY code"
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut rows = sqlx::query!(
        r#"SELECT a.id,a.code,a.name,a.class_id,a.acquired,a.available,a.cost::text AS "cost!",
             a.residual::text AS "residual!",a.months,a.posted,a.acquisition_journal_id,c.name AS class_name
           FROM fixed_assets a JOIN asset_classes c ON c.id=a.class_id
           ORDER BY a.acquired DESC,a.code LIMIT 26 OFFSET $1"#,
        (page - 1) * 25
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let has_next = rows.len() > 25;
    rows.truncate(25);
    let ids = rows.iter().map(|r| r.id).collect::<Vec<_>>();
    let mut disposals = HashMap::new();
    let charges = if ids.is_empty() {
        vec![]
    } else {
        let entries = sqlx::query!(
            r#"SELECT d.asset_id,d.kind,d.date,d.proceeds::text AS "proceeds!",d.vat_amount::text AS "vat_amount!",
                d.carrying_value::text AS "carrying_value!",d.gain_loss::text AS "gain_loss!",
                d.reference,d.journal_id,j.sequence AS "sequence?"
               FROM asset_disposals d LEFT JOIN finance_journals j ON j.id=d.journal_id
               WHERE d.asset_id=ANY($1)"#,
            &ids
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        for d in entries {
            disposals.insert(
                d.asset_id,
                AssetDisposal {
                    asset_id: d.asset_id,
                    kind: d.kind,
                    date: iso_date(d.date),
                    proceeds: d.proceeds,
                    vat_amount: d.vat_amount,
                    carrying_value: d.carrying_value,
                    gain_loss: d.gain_loss,
                    reference: d.reference,
                    journal_id: d.journal_id,
                    journal_no: d.sequence.map(journal_number),
                },
            );
        }
        sqlx::query_as!(
            AssetCharge,
            r#"SELECT id,asset_id,period,date::text AS "date!",amount::text AS "amount!",journal_id
               FROM asset_charges WHERE asset_id=ANY($1) ORDER BY asset_id,period"#,
            &ids
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
    };
    let mut assets = Vec::with_capacity(rows.len());
    for row in rows {
        let disposal = disposals.remove(&row.id);
        let book_value = if disposal.is_some() {
            0
        } else {
            let cost = won(&row.cost)?;
            cost - depreciation_through(cost, won(&row.residual)?, row.months, row.posted)
        };
        let next_date = (disposal.is_none() && row.posted < row.months)
            .then(|| depreciation_date(row.available, row.posted + 1));
        assets.push(AssetRow {
            id: row.id,
            code: row.code,
            name: row.name,
            class_id: row.class_id,
            acquired: iso_date(row.acquired),
            available: iso_date(row.available),
            cost: row.cost,
            residual: row.residual,
            months: row.months,
            posted: row.posted,
            acquisition_journal_id: row.acquisition_journal_id,
            class_name: row.class_name,
            disposal,
            book_value: book_value.to_string(),
            next_date,
        });
    }
    let accounts = finance_source_accounts(&mut tx).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(AssetView {
        classes,
        accounts,
        assets,
        charges,
        page,
        has_next,
        today: app_today(),
    })
}
