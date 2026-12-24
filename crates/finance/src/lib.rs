//! 총계정원장, 전표 전기, 회계기간과 재무제표.
pub mod accounts;
pub mod assets;
mod authorize;
mod bank;
mod credits;
mod dto;
pub mod inventory;
pub mod journal;
mod ledger_command;
mod ledger_routes;
pub mod open_items;
mod payroll;
pub mod periods;
pub mod posting;
mod reports;
mod routes;
mod settlements;
pub mod statements;
pub mod valuation;

pub use authorize::authorize;
pub use routes::router;

use ax_kernel::money::won;

const PAGE_SIZE: i64 = 50;
