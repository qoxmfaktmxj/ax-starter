//! 검토와 상신은 같은 과정, 좌석과 결재선을 다시 확인한다.
use super::{
    EducationSnapshot, assert_open_draft,
    dto::{EducationReview, EducationReviewStep, EducationSubmitCommand},
    snapshot::not_found,
};
use crate::{
    approvals::{NewApprovalHeader, create_approval},
    policies::{Assignee, PolicyKind, resolve_policy},
    policy,
    training::enrollment::{TrainingSeat, check_training_seat},
};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    command,
    db::{self, Tx, db_error},
    validate::{js_trim, parse_id},
    version, write,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

const SUBMIT: &str = "education.submit";

struct ReviewData {
    review: EducationReview,
    header: NewApprovalHeader,
    line: Vec<Assignee>,
    policy_version_id: Uuid,
}

fn review_token(
    id: &str,
    version: i32,
    snapshot: &EducationSnapshot,
    header: &NewApprovalHeader,
    line: &[Assignee],
    policy_version_id: Uuid,
    training: Option<TrainingSeat>,
) -> String {
    // TS는 경로 원문의 대소문자를 유지하고 회차가 없는 과정의 training 키는 생략한다.
    let mut input = json!({
        "id":id,"version":version,"snapshot":snapshot,"header":header,"line":line,"policyVersionId":policy_version_id
    });
    if let Some(seat) = training {
        input["training"] = json!(seat);
    }
    command::digest(&input)
}

struct Draft {
    course_id: Option<String>,
    reason: String,
    row_version: i32,
}

async fn review_data(
    tx: &mut Tx,
    actor: &Actor,
    id: &str,
    writing: bool,
) -> Result<ReviewData, ApiProblem> {
    let draft_id = parse_id(id)?;
    let draft = if writing {
        sqlx::query_as!(
            Draft,
            "SELECT course_id,reason,row_version FROM education_drafts WHERE id=$1 AND owner_id=$2 FOR UPDATE",
            draft_id,
            actor.actor_id
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            Draft,
            "SELECT course_id,reason,row_version FROM education_drafts WHERE id=$1 AND owner_id=$2 FOR SHARE",
            draft_id,
            actor.actor_id
        )
        .fetch_optional(&mut **tx)
        .await
    }
    .map_err(|e| db_error(&e))?
    .ok_or_else(not_found)?;
    assert_open_draft(tx, draft_id).await?;
    let course_id = draft
        .course_id
        .filter(|s| !s.is_empty() && !js_trim(&draft.reason).is_empty())
        .ok_or_else(|| ApiProblem::invalid("교육 과정과 신청 사유를 입력하세요."))?;
    let (Some(employee_id), Some(_)) = (actor.employee_id, actor.org_id) else {
        return Err(ApiProblem::invalid(
            "신청 계정의 사원과 소속 조직을 확인하세요.",
        ));
    };
    let course = sqlx::query!(
        "SELECT id,code,name,accepting_requests FROM education_courses WHERE id=$1 FOR SHARE",
        course_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .filter(|c| c.accepting_requests)
    .ok_or_else(|| ApiProblem::invalid("모집 중인 교육 과정을 선택하세요."))?;
    let training = check_training_seat(tx, &course.id, employee_id, writing).await?;
    let resolved = resolve_policy(tx, actor, PolicyKind::Education).await?;
    let header = NewApprovalHeader {
        kind: "education".to_owned(),
        title: format!("{} / {}", course.code, course.name),
        identity: resolved.identity,
    };
    let snapshot = EducationSnapshot {
        course_id: course.id,
        course_code: course.code,
        course_name: course.name,
        reason: draft.reason,
    };
    let line = resolved.line;
    let policy_version_id = resolved.policy_version_id;
    let token = review_token(
        id,
        draft.row_version,
        &snapshot,
        &header,
        &line,
        policy_version_id,
        training,
    );
    let steps = line
        .iter()
        .map(|step| EducationReviewStep {
            label: step.label.clone(),
            name: step.name.clone(),
        })
        .collect();
    Ok(ReviewData {
        review: EducationReview {
            snapshot,
            row_version: draft.row_version,
            steps,
            review_token: token,
        },
        header,
        line,
        policy_version_id,
    })
}

pub(super) async fn review(
    pool: &PgPool,
    session: &Actor,
    id: &str,
) -> Result<EducationReview, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, policy).await?;
    write::require_grant(session, &actor, Permission::EducationSubmit)?;
    let data = review_data(&mut tx, &actor, id, false).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(data.review)
}

async fn apply(
    tx: &mut Tx,
    actor: &Actor,
    id: &str,
    draft_id: Uuid,
    input: &EducationSubmitCommand,
) -> Result<Value, ApiProblem> {
    let data = review_data(tx, actor, id, true).await?;
    version::check(data.review.row_version, input.row_version)?;
    if data.review.review_token != input.review_token {
        return Err(version::conflict());
    }
    let result = create_approval(tx, data.header, data.line, Some(data.policy_version_id)).await?;
    let snapshot = data.review.snapshot;
    sqlx::query!(
        "INSERT INTO education_submissions(approval_id,draft_id,course_id,course_code,course_name,reason)
         VALUES ($1,$2,$3,$4,$5,$6)",
        result.id,
        draft_id,
        snapshot.course_id,
        snapshot.course_code,
        snapshot.course_name,
        snapshot.reason
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!(result))
}

pub(super) async fn submit(
    pool: &PgPool,
    session: &Actor,
    id: &str,
    input: EducationSubmitCommand,
) -> Result<Value, ApiProblem> {
    let draft_id = parse_id(id)?;
    let payload = input.hash_input(id);
    write::authorized_write(
        pool,
        session,
        policy,
        SUBMIT,
        &[Permission::EducationSubmit],
        |mut tx, actor| async move {
            let owner = sqlx::query_scalar!(
                "SELECT id FROM education_drafts WHERE id=$1 AND owner_id=$2",
                draft_id,
                actor.actor_id
            )
            .fetch_optional(&mut *tx)
            .await;
            match owner {
                Ok(Some(_)) => {}
                Ok(None) => return (tx, Err(not_found())),
                Err(e) => return (tx, Err(db_error(&e))),
            }
            let actor = &actor;
            let input = &input;
            command::run(
                tx,
                actor,
                SUBMIT,
                &input.request_id,
                &payload,
                &["status", "steps"],
                |mut tx| async move {
                    let result = apply(&mut tx, actor, id, draft_id, input).await;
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
    use crate::policies::ApplicantIdentity;

    #[test]
    fn review_tokens_match_node_with_and_without_training() {
        let uuid = uuid::uuid!("11111111-1111-4111-8111-111111111111");
        let snapshot = EducationSnapshot {
            course_id: "1".into(),
            course_code: "ED-001".into(),
            course_name: "교육".into(),
            reason: " 사유 ".into(),
        };
        let header = NewApprovalHeader {
            kind: "education".into(),
            title: "ED-001 / 교육".into(),
            identity: ApplicantIdentity {
                owner_id: uuid,
                employee_id: uuid,
                org_id: uuid,
                applicant: "신청자".into(),
                organization: "조직".into(),
            },
        };
        let line = [Assignee {
            label: "검토".into(),
            employee_id: uuid,
            account_id: uuid,
            name: "심사자".into(),
            required_org_id: None,
        }];
        let token = |seat| {
            review_token(
                "A0000000-0000-4000-8000-000000000001",
                3,
                &snapshot,
                &header,
                &line,
                uuid,
                seat,
            )
        };
        assert_eq!(
            token(None),
            "b3b29c58574b09c9a57ac0a9e09290cf4135266672605e53536663947f70a150"
        );
        assert_eq!(
            token(Some(TrainingSeat {
                offering_version: 2,
                course_version: 5
            })),
            "0599d3e54a544329b4c88a1081fa106275b6c20985e1bf413096eb89e9c01ab3"
        );
    }
}
