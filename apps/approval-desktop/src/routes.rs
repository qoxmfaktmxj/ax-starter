use crate::native::{Client, Route};
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum Area {
    Home,
    Hr,
    Erp,
    Approval,
    Chat,
    Mail,
    Admin,
    Preferences,
}
impl Area {
    pub const ALL: [Self; 8] = [
        Self::Home,
        Self::Hr,
        Self::Erp,
        Self::Approval,
        Self::Chat,
        Self::Mail,
        Self::Admin,
        Self::Preferences,
    ];
    pub fn name(self) -> (&'static str, &'static str) {
        match self {
            Self::Home => ("홈", "Home"),
            Self::Hr => ("HR", "HR"),
            Self::Erp => ("ERP", "ERP"),
            Self::Approval => ("결재", "Approvals"),
            Self::Chat => ("채팅", "Chat"),
            Self::Mail => ("메일", "Mail"),
            Self::Admin => ("관리", "Admin"),
            Self::Preferences => ("설정", "Settings"),
        }
    }
    pub fn glyph(self) -> &'static str {
        match self {
            Self::Home => "\u{e80f}",
            Self::Hr => "\u{e716}",
            Self::Erp => "\u{e7bf}",
            Self::Approval => "\u{e8fd}",
            Self::Chat => "\u{e8bd}",
            Self::Mail => "\u{e715}",
            Self::Admin => "\u{e9d9}",
            Self::Preferences => "\u{e713}",
        }
    }
}
impl Route {
    pub const ALL: [Self; 16] = [
        Self::Home,
        Self::Profile,
        Self::Employees,
        Self::Organization,
        Self::Training,
        Self::PurchaseRequests,
        Self::PurchaseOrders,
        Self::Receipts,
        Self::Submitted,
        Self::Approvals,
        Self::Chat,
        Self::ChatRetention,
        Self::Mail,
        Self::Policies,
        Self::Audit,
        Self::Settings,
    ];
    pub fn area(self) -> Area {
        match self {
            Self::Home => Area::Home,
            Self::Profile | Self::Employees | Self::Organization | Self::Training => Area::Hr,
            Self::PurchaseRequests | Self::PurchaseOrders | Self::Receipts => Area::Erp,
            Self::Approvals | Self::Submitted => Area::Approval,
            Self::Mail => Area::Mail,
            Self::Chat | Self::ChatRetention => Area::Chat,
            Self::Audit | Self::Policies => Area::Admin,
            Self::Settings | Self::Design => Area::Preferences,
        }
    }
    pub fn name(self) -> (&'static str, &'static str) {
        match self {
            Self::Home => ("그룹웨어", "Groupware"),
            Self::Profile => ("내 인사정보", "My HR profile"),
            Self::Employees => ("사원관리", "Employees"),
            Self::Organization => ("인사/조직", "HR and organization"),
            Self::Training => ("내 신청함", "My requests"),
            Self::PurchaseRequests => ("구매요청", "Purchase requests"),
            Self::PurchaseOrders => ("발주 대기", "Purchase orders"),
            Self::Receipts => ("입고 장부", "Goods receipt register"),
            Self::Submitted => ("상신한 건", "Submitted by me"),
            Self::Approvals => ("내 결재함", "My approvals"),
            Self::Mail => ("메일", "Mail"),
            Self::Chat => ("대화방", "Conversations"),
            Self::ChatRetention => ("채팅 보관 설정", "Chat retention"),
            Self::Policies => ("결재선 관리", "Approval policies"),
            Self::Audit => ("감사 기록", "Audit log"),
            Self::Settings => ("화면 설정", "Display settings"),
            Self::Design => ("디자인 시스템", "Design system"),
        }
    }
    pub fn allowed(self, c: &Client) -> bool {
        match self {
            Self::Home | Self::Settings | Self::Design => true,
            Self::Profile | Self::Employees | Self::Organization => c.can("emp.read"),
            Self::Training => c.can("education.draft"),
            Self::Submitted => c.can("education.draft") || c.can("purchase.request"),
            Self::Approvals => c.can("approval.decide"),
            Self::Mail => c.can("mail.use"),
            Self::Chat => c.can("chat.use"),
            Self::ChatRetention => c.can("chat.retention.manage"),
            Self::Policies => c.can("approval.policy.manage"),
            Self::Audit => c.can("audit.read"),
            Self::PurchaseRequests => c.can("purchase.request"),
            Self::PurchaseOrders | Self::Receipts => c.can("purchase.order.create"),
        }
    }
}
