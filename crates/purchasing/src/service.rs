//! 구매 초안 저장, 검토와 결재 상신. TS packages/server/purchasing/service.ts.
use crate::dto::*;
use ax_approval::{
    approvals::{NewApprovalHeader, create_approval},
    education::SubmitCommand,
    policies::{Assignee, PolicyKind, resolve_policy},
};
use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    command,
    db::{self, Tx, db_error},
    validate::parse_id,
    version, write,
};
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use std::collections::{HashMap, HashSet};
use time::OffsetDateTime;
use uuid::Uuid;

const SAVE: &str = "purchase.save";
const SUBMIT: &str = "purchase.submit";

pub(crate) fn not_found() -> ApiProblem {
    ApiProblem::not_found("신청서를 찾을 수 없습니다.")
}

pub(crate) async fn workspace(
    pool: &PgPool,
    session: &Actor,
) -> Result<PurchaseWorkspace, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    write::require_grant(session, &actor, Permission::PurchaseRequest)?;
    let items = sqlx::query_as!(
        PurchaseItem,
        "SELECT id,code,name,unit FROM purchase_items WHERE active ORDER BY code"
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let drafts = sqlx::query!(
        r#"SELECT d.id,d.lines AS "lines: Json<Vec<DraftLine>>",d.row_version
           FROM purchase_drafts d WHERE d.owner_id=$1
             AND NOT EXISTS (SELECT 1 FROM purchase_submissions s WHERE s.draft_id=d.id)
           ORDER BY d.updated_at DESC,d.id"#,
        actor.actor_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .into_iter()
    .map(|d| PurchaseDraft {
        id: d.id,
        lines: d.lines.0,
        row_version: d.row_version,
    })
    .collect();
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(PurchaseWorkspace { items, drafts })
}

async fn owned(tx: &mut Tx, owner: Uuid, id: &str) -> Result<PurchaseDraft, ApiProblem> {
    let draft = sqlx::query!(
        r#"SELECT id,lines AS "lines: Json<Vec<DraftLine>>",row_version FROM purchase_drafts
           WHERE id=$1 AND owner_id=$2 FOR UPDATE"#,
        parse_id(id)?,
        owner
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(not_found)?;
    Ok(PurchaseDraft {
        id: draft.id,
        lines: draft.lines.0,
        row_version: draft.row_version,
    })
}

async fn assert_open(tx: &mut Tx, id: Uuid) -> Result<(), ApiProblem> {
    let approval = sqlx::query_scalar!(
        "SELECT approval_id FROM purchase_submissions WHERE draft_id=$1",
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if approval.is_some() {
        let mut error = ApiProblem::conflict("이미 상신한 구매요청입니다.", "ALREADY_SUBMITTED");
        error.approval_id = approval;
        return Err(error);
    }
    Ok(())
}

// UUID 비교에만 DB와 같은 값을 사용한다. 서명과 검토 토큰은 입력 원문을 보존한다.
fn check_line_ids(lines: &[DraftLine]) -> Result<(), ApiProblem> {
    let mut seen = HashSet::with_capacity(lines.len());
    for line in lines {
        if !seen.insert(parse_id(&line.id)?) {
            return Err(ApiProblem::invalid("중복된 품목 행입니다."));
        }
    }
    Ok(())
}

async fn persist(
    tx: &mut Tx,
    owner: Uuid,
    input: &PurchaseSave,
    draft: Option<PurchaseDraft>,
) -> Result<Value, ApiProblem> {
    let lines = input.lines();
    check_line_ids(lines)?;
    if let PurchaseSave::Update(edit) = input {
        let d = draft.ok_or_else(not_found)?;
        version::check(d.row_version, edit.row_version)?;
        let row = sqlx::query!(
            "UPDATE purchase_drafts SET lines=$2,row_version=$3,updated_at=date_trunc('milliseconds',$4::timestamptz)
             WHERE id=$1 RETURNING id,row_version",
            d.id,
            json!(lines),
            version::next(d.row_version)?,
            OffsetDateTime::now_utc()
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        Ok(json!({"id":row.id,"rowVersion":row.row_version}))
    } else {
        let row = sqlx::query!(
            "INSERT INTO purchase_drafts(owner_id,lines) VALUES($1,$2) RETURNING id,row_version",
            owner,
            json!(lines)
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        Ok(json!({"id":row.id,"rowVersion":row.row_version}))
    }
}

pub(crate) async fn save(
    pool: &PgPool,
    session: &Actor,
    input: PurchaseSave,
) -> Result<Value, ApiProblem> {
    let payload = input.hash_input();
    let input = &input;
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        SAVE,
        &[Permission::PurchaseRequest],
        |mut tx, actor| async move {
            let owner = actor.actor_id;
            let draft = if let PurchaseSave::Update(edit) = input {
                let d = match owned(&mut tx, owner, &edit.id).await {
                    Ok(d) => d,
                    Err(e) => return (tx, Err(e)),
                };
                if let Err(e) = assert_open(&mut tx, d.id).await {
                    return (tx, Err(e));
                }
                Some(d)
            } else {
                None
            };
            command::run(
                tx,
                &actor,
                SAVE,
                input.request_id(),
                &payload,
                &["lines"],
                |mut tx| async move {
                    let result = persist(&mut tx, owner, input, draft).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

struct Validated {
    review: PurchaseReview,
    header: NewApprovalHeader,
    line: Vec<Assignee>,
    policy_version_id: Uuid,
}

fn review_token(
    id: Uuid,
    version: i32,
    lines: &[PurchaseReviewLine],
    header: &NewApprovalHeader,
    line: &[Assignee],
    policy_version_id: Uuid,
) -> String {
    command::digest(
        &json!({"id":id,"version":version,"lines":lines,"header":header,"line":line,"policyVersionId":policy_version_id}),
    )
}

async fn validated(
    tx: &mut Tx,
    actor: &Actor,
    draft: PurchaseDraft,
) -> Result<Validated, ApiProblem> {
    assert_open(tx, draft.id).await?;
    check_line_ids(&draft.lines)?;
    let ids = draft
        .lines
        .iter()
        .filter_map(|l| l.item_id.as_deref())
        .collect::<HashSet<_>>();
    if ids.is_empty() || ids.len() != draft.lines.len() {
        return Err(ApiProblem::invalid("중복 없이 각 행의 품목을 선택하세요."));
    }
    let ids = ids
        .into_iter()
        .map(parse_id)
        .collect::<Result<Vec<_>, _>>()?;
    let items = sqlx::query_as!(
        PurchaseItem,
        "SELECT id,code,name,unit FROM purchase_items WHERE id=ANY($1) AND active ORDER BY id FOR SHARE",
        &ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .into_iter()
    .map(|i| (i.id.to_string(), i))
    .collect::<HashMap<_, _>>();
    let mut lines = Vec::with_capacity(draft.lines.len());
    for l in draft.lines {
        let item = l.item_id.as_ref().and_then(|id| items.get(id));
        let (Some(item), Some(quantity)) = (item, l.quantity.filter(|&q| q > 0)) else {
            return Err(ApiProblem::invalid(
                "활성 품목과 양의 정수 수량을 입력하세요.",
            ));
        };
        lines.push(PurchaseReviewLine {
            source_line_id: l.id,
            id: item.id,
            name: item.name.clone(),
            code: item.code.clone(),
            unit: item.unit.clone(),
            quantity,
        });
    }
    let resolved = resolve_policy(tx, actor, PolicyKind::Purchase).await?;
    let mut title = lines[0].name.clone();
    if lines.len() > 1 {
        title.push_str(&format!(" 외 {}종", lines.len() - 1))
    }
    let header = NewApprovalHeader {
        kind: "purchase".into(),
        title,
        identity: resolved.identity,
    };
    let line = resolved.line;
    let policy_version_id = resolved.policy_version_id;
    let review_token = review_token(
        draft.id,
        draft.row_version,
        &lines,
        &header,
        &line,
        policy_version_id,
    );
    let steps = line
        .iter()
        .map(|s| PurchaseReviewStep {
            label: s.label.clone(),
            name: s.name.clone(),
        })
        .collect();
    Ok(Validated {
        review: PurchaseReview {
            steps,
            lines,
            row_version: draft.row_version,
            review_token,
        },
        header,
        line,
        policy_version_id,
    })
}

pub(crate) async fn review(
    pool: &PgPool,
    session: &Actor,
    id: &str,
) -> Result<PurchaseReview, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    write::require_grant(session, &actor, Permission::PurchaseRequest)?;
    let draft = owned(&mut tx, actor.actor_id, id).await?;
    let data = validated(&mut tx, &actor, draft).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(data.review)
}

async fn submit_draft(
    tx: &mut Tx,
    actor: &Actor,
    draft: PurchaseDraft,
    input: &SubmitCommand,
) -> Result<Value, ApiProblem> {
    let draft_id = draft.id;
    let data = validated(tx, actor, draft).await?;
    version::check(data.review.row_version, input.row_version)?;
    if data.review.review_token != input.review_token {
        return Err(version::conflict());
    }
    let result = create_approval(tx, data.header, data.line, Some(data.policy_version_id)).await?;
    sqlx::query!(
        "INSERT INTO purchase_submissions(approval_id,draft_id) VALUES($1,$2)",
        result.id,
        draft_id
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    sqlx::query!(
        "INSERT INTO purchase_lines(approval_id,source_line_id,ordinal,item_id,code,name,unit,quantity)
         SELECT $1,(line->>'sourceLineId')::uuid,ordinal::int,(line->>'id')::uuid,line->>'code',line->>'name',
                line->>'unit',(line->>'quantity')::int
         FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS entries(line,ordinal)",
        result.id,
        json!(data.review.lines)
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!(result))
}

pub(crate) async fn submit(
    pool: &PgPool,
    session: &Actor,
    id: &str,
    input: SubmitCommand,
) -> Result<Value, ApiProblem> {
    let payload = input.hash_input(id);
    let input = &input;
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        SUBMIT,
        &[Permission::PurchaseRequest],
        |mut tx, actor| async move {
            let draft = match owned(&mut tx, actor.actor_id, id).await {
                Ok(draft) => draft,
                Err(e) => return (tx, Err(e)),
            };
            let actor = &actor;
            command::run(
                tx,
                actor,
                SUBMIT,
                &input.request_id,
                &payload,
                &["status", "steps"],
                |mut tx| async move {
                    let result = submit_draft(&mut tx, actor, draft, input).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use ax_approval::policies::ApplicantIdentity;

    #[test]
    #[allow(clippy::unwrap_used)]
    fn line_ids_are_unique_by_uuid_without_rewriting_the_payload() {
        let upper = "A0000000-0000-4000-8000-000000000001";
        let other = "A0000000-0000-4000-8000-000000000002";
        let line = |id: &str| DraftLine {
            id: id.to_owned(),
            item_id: None,
            quantity: None,
        };
        let lines = [line(upper), line(other)];
        assert!(check_line_ids(&lines).is_ok());
        assert_eq!(lines[0].id, upper);
        for duplicate in [line(upper), line(&upper.to_ascii_lowercase())] {
            let error = check_line_ids(&[line(upper), duplicate]).unwrap_err();
            assert_eq!(error.status, 422);
            assert_eq!(error.code, "VALIDATION");
            assert_eq!(error.message, "중복된 품목 행입니다.");
        }
    }

    #[test]
    fn token_uses_draft_id_and_original_source_line_spelling() {
        let id = Uuid::from_bytes([0x11; 16]);
        let lines = [PurchaseReviewLine {
            source_line_id: "A0000000-0000-4000-8000-000000000001".into(),
            id,
            name: "합성 품목".into(),
            code: "ITEM".into(),
            unit: "EA".into(),
            quantity: 7,
        }];
        let header = NewApprovalHeader {
            kind: "purchase".into(),
            title: "합성 품목".into(),
            identity: ApplicantIdentity {
                owner_id: id,
                employee_id: id,
                org_id: id,
                applicant: "신청자".into(),
                organization: "조직".into(),
            },
        };
        let assignees = [Assignee {
            label: "검토".into(),
            employee_id: id,
            account_id: id,
            name: "승인자".into(),
            required_org_id: None,
        }];
        assert_eq!(
            review_token(id, 3, &lines, &header, &assignees, id),
            "9952ca55d23a04779d25ee56d5bf5d4167d917cd0f8baa38821fbc81447f8000"
        );
    }
}
