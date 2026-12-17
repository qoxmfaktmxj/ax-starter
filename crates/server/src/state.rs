//! 라우터 상태와 포트 주입(모듈 계획 0.7절). 업무 크레이트는 `FromRef`로 필요한 부분만 받는다.
//! ax-org는 ax-pay를 import하지 않고, 여기서 ax-pay 어댑터를 ax-org 포트로 넣는다.

use std::sync::Arc;

use ax_approval::ports::ApprovalSnapshotPort;
use ax_kernel::Config;
use ax_org::ports::PayrollSalaryPort;
use axum::extract::FromRef;
use sqlx::PgPool;

#[derive(Clone, FromRef)]
pub struct AppState {
    pub db: PgPool,
    pub config: Arc<Config>,
    pub chat: Arc<ax_groupware::chat::Hub>,
    pub payroll_salary: Arc<dyn PayrollSalaryPort>,
    pub approval_snapshots: Arc<dyn ApprovalSnapshotPort>,
}

impl AppState {
    pub fn new(db: PgPool, config: Arc<Config>) -> Self {
        Self {
            chat: ax_groupware::chat::Hub::start(db.clone(), Arc::clone(&config)),
            db,
            config,
            payroll_salary: Arc::new(ax_pay::adapters::PayrollSalaryAdapter),
            approval_snapshots: Arc::new(ax_purchasing::snapshot::PurchaseSnapshotAdapter),
        }
    }
}
