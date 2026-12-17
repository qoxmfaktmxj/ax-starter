use std::collections::HashSet;

use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    command,
    db::{self, Tx, db_error},
    validate::parse_id,
    version, write,
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    dto::{PolicyEdit, PolicyKind, PolicySource, PolicyView, PreviewPolicy, PublishPolicy},
    resolve::{load_steps, resolve_steps},
};

#[derive(Serialize, ToSchema)]
pub(super) struct PolicyDirectory {
    policies: Vec<PolicyView>,
    employees: Vec<PolicyEmployee>,
    applicants: Vec<PolicyApplicant>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct PolicyEmployee {
    id: Uuid,
    name: String,
    employee_no: String,
}

#[derive(Serialize, ToSchema)]
struct PolicyApplicant {
    id: Uuid,
    subject: String,
    issuer: String,
}

#[derive(Serialize, ToSchema)]
pub(super) struct PolicyPreviewStep {
    label: String,
    name: String,
}

async fn authorize(tx: &mut Tx, session: &Actor) -> Result<(), ApiProblem> {
    let actor = write::approval_actor(tx, session, crate::policy).await?;
    write::require_grant(session, &actor, Permission::ApprovalPolicyManage)
}

pub(super) async fn directory(
    pool: &PgPool,
    session: &Actor,
) -> Result<PolicyDirectory, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    authorize(&mut tx, session).await?;
    let mut policies = Vec::new();
    for kind in [PolicyKind::Education, PolicyKind::Purchase] {
        let head = sqlx::query!(
            "SELECT revision,version_id FROM approval_policies WHERE kind=$1",
            kind.as_str()
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        let revision = head.as_ref().map_or(0, |h| i64::from(h.revision));
        let steps = match head.and_then(|h| h.version_id) {
            Some(id) => load_steps(&mut tx, id).await?,
            None => vec![],
        };
        policies.push(PolicyView {
            kind,
            revision,
            steps,
        });
    }
    let employees = sqlx::query_as!(PolicyEmployee,
        "SELECT id,name,employee_no FROM employees WHERE status='ACTIVE' AND deleted_at IS NULL ORDER BY employee_no"
    ).fetch_all(&mut *tx).await.map_err(|e|db_error(&e))?;
    let applicants = sqlx::query_as!(
        PolicyApplicant,
        "SELECT id,subject,issuer FROM app_users WHERE active=1 ORDER BY subject,issuer"
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(PolicyDirectory {
        policies,
        employees,
        applicants,
    })
}

pub(super) async fn preview(
    pool: &PgPool,
    session: &Actor,
    cmd: PreviewPolicy,
) -> Result<Vec<PolicyPreviewStep>, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    authorize(&mut tx, session).await?;
    let (line, _) =
        resolve_steps(&mut tx, parse_id(&cmd.applicant_id)?, None, &cmd.edit.steps).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(line
        .into_iter()
        .map(|step| PolicyPreviewStep {
            label: step.label,
            name: step.name,
        })
        .collect())
}

const OPERATION: &str = "policy.publish";

pub(super) async fn publish(
    pool: &PgPool,
    session: &Actor,
    cmd: PublishPolicy,
) -> Result<Value, ApiProblem> {
    let input = cmd.hash_input();
    write::authorized_write(
        pool,
        session,
        crate::policy,
        OPERATION,
        &[Permission::ApprovalPolicyManage],
        |tx, actor| async move {
            let actor_id = actor.actor_id;
            command::run(
                tx,
                &actor,
                OPERATION,
                &cmd.request_id,
                &input,
                &["policyVersion", "steps"],
                |mut tx| async move {
                    let result = save(&mut tx, actor_id, &cmd.edit).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn save(tx: &mut Tx, actor_id: Uuid, edit: &PolicyEdit) -> Result<Value, ApiProblem> {
    let kind = edit.kind.as_str();
    sqlx::query!(
        "INSERT INTO approval_policies (kind) VALUES ($1) ON CONFLICT DO NOTHING",
        kind
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let previous = sqlx::query_scalar!(
        "SELECT revision FROM approval_policies WHERE kind=$1 FOR UPDATE",
        kind
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    version::check(previous, edit.revision)?;
    let named: Vec<_> = edit
        .steps
        .iter()
        .filter_map(|step| step.employee_id.as_deref())
        .collect();
    if named.iter().collect::<HashSet<_>>().len() != named.len()
        || edit
            .steps
            .iter()
            .filter(|s| matches!(s.source, PolicySource::OrgManagerOfApplicant))
            .count()
            > 1
    {
        return Err(ApiProblem::invalid("중복된 결재자 기준을 확인하세요."));
    }
    if !named.is_empty() {
        let ids = named
            .into_iter()
            .map(parse_id)
            .collect::<Result<Vec<_>, _>>()?;
        let active = sqlx::query_scalar!(
            "SELECT id FROM employees WHERE id=ANY($1::uuid[]) AND status='ACTIVE' AND deleted_at IS NULL FOR SHARE",
            &ids
        ).fetch_all(&mut **tx).await.map_err(|e|db_error(&e))?;
        if active.len() != ids.len() {
            return Err(ApiProblem::invalid("재직 중인 지정 사원을 선택하세요."));
        }
    }
    let revision = version::next(previous)?;
    let id = sqlx::query_scalar!(
        "INSERT INTO approval_policy_versions (kind,version,published_by) VALUES ($1,$2,$3) RETURNING id",
        kind,revision,actor_id
    ).fetch_one(&mut **tx).await.map_err(|e|db_error(&e))?;
    sqlx::query!(
        "INSERT INTO approval_policy_steps (version_id,ordinal,label,source,employee_id)
         SELECT $1,ordinal::int,step->>'label',step->>'source',(step->>'employeeId')::uuid
         FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS items(step,ordinal)",
        id,
        json!(edit.steps)
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    sqlx::query!(
        "UPDATE approval_policies SET revision=$2,version_id=$3 WHERE kind=$1",
        kind,
        revision,
        id
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":id,"revision":revision}))
}
