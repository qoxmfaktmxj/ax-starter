//! 조직 개요. TS `packages/server/organization/service.ts`, `packages/contracts/organization.ts`.

mod read;

pub use read::{
    CorporationRef, DirectoryAccount, DirectoryEmployee, DirectoryOrg, ManagedOrg,
    OrganizationManagement, OrganizationOverview, OrganizationSelf, OverviewView, overview,
};
