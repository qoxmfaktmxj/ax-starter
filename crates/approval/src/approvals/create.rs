//! 신청 업무가 연 트랜잭션 안에서 결재 요청과 결재선 스냅샷을 저장한다.
use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
    rules::{DocumentKind, document_number},
};
use serde::Serialize;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::policies::{ApplicantIdentity, Assignee};

// 검토 토큰은 kind, title 다음에 신청자 필드를 펼친 TS 객체 순서를 사용한다.
#[derive(Debug, Clone, Serialize)]
pub struct NewApprovalHeader {
    pub kind: String,
    pub title: String,
    #[serde(flatten)]
    pub identity: ApplicantIdentity,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalResult {
    pub id: Uuid,
    pub receipt: String,
    pub status: String,
    pub row_version: i32,
}

pub async fn create_approval(
    tx: &mut Tx,
    header: NewApprovalHeader,
    line: Vec<Assignee>,
    policy_version_id: Option<Uuid>,
) -> Result<ApprovalResult, ApiProblem> {
    if line.is_empty() {
        return Err(ApiProblem::invalid("결재자가 필요합니다."));
    }
    let person = header.identity;
    let saved = sqlx::query!(
        r#"INSERT INTO approval_requests (kind,title,owner_id,employee_id,org_id,applicant,organization,policy_version_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING id,receipt,status::text AS "status!",row_version"#,
        header.kind, header.title, person.owner_id, person.employee_id, person.org_id,
        person.applicant, person.organization, policy_version_id
    ).fetch_one(&mut **tx).await.map_err(|e| db_error(&e))?;
    sqlx::query!(
        r#"INSERT INTO approval_steps (request_id,ordinal,label,employee_id,account_id,name,required_org_id,status)
           SELECT $1,ordinal::int,step->>'label',(step->>'employeeId')::uuid,(step->>'accountId')::uuid,
                  step->>'name',(step->>'requiredOrgId')::uuid,
                  (CASE WHEN ordinal=1 THEN 'PENDING' ELSE 'WAITING' END)::approval_step_status
           FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS items(step,ordinal)"#,
        saved.id, serde_json::json!(line)
    ).execute(&mut **tx).await.map_err(|e| db_error(&e))?;
    Ok(ApprovalResult {
        id: saved.id,
        receipt: document_number(DocumentKind::ApprovalReceipt, saved.receipt),
        status: saved.status,
        row_version: saved.row_version,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ax_kernel::command::stringify;
    use serde_json::json;

    #[test]
    fn review_token_preserves_header_and_assignee_field_order() {
        let owner = Uuid::from_u128(1);
        let employee = Uuid::from_u128(2);
        let org = Uuid::from_u128(3);
        let approver = Uuid::from_u128(4);
        let account = Uuid::from_u128(5);
        let header = NewApprovalHeader {
            kind: "education".into(),
            title: "교육".into(),
            identity: ApplicantIdentity {
                owner_id: owner,
                employee_id: employee,
                org_id: org,
                applicant: "신청자".into(),
                organization: "조직".into(),
            },
        };
        let step = Assignee {
            label: "검토".into(),
            employee_id: approver,
            account_id: account,
            name: "검토자".into(),
            required_org_id: None,
        };
        let expected = json!({
            "header": {"kind":"education","title":"교육","ownerId":owner,"employeeId":employee,
                       "orgId":org,"applicant":"신청자","organization":"조직"},
            "line": [{"label":"검토","employeeId":approver,"accountId":account,
                      "name":"검토자","requiredOrgId":null}]
        });
        assert_eq!(
            stringify(&json!({"header":header,"line":[step]})),
            stringify(&expected)
        );
    }
}
