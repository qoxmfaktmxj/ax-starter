mod audit;
mod documents;
mod policies;

use crate::native::{Client, Route};
use gpui::{AnyView, App, Window, prelude::*};

pub fn view(route: Route, client: Client, _window: &mut Window, cx: &mut App) -> AnyView {
    match route {
        Route::Submitted | Route::Approvals => cx
            .new(|cx| documents::Documents::new(route, client, cx))
            .into(),
        Route::Policies => cx.new(|cx| policies::Policies::new(client, cx)).into(),
        Route::Audit => cx.new(|cx| audit::Audit::new(client, cx)).into(),
        _ => unreachable!("workflow route"),
    }
}

fn visit(route: Route, cx: &App) -> u64 {
    cx.try_global::<crate::native::Navigation>()
        .filter(|nav| nav.route == Some(route))
        .map_or(0, |nav| nav.revision)
}

fn status(value: &str, cx: &App) -> String {
    let words = match value {
        "PENDING" => ("결재 대기", "Pending"),
        "APPROVED" => ("승인", "Approved"),
        "REJECTED" => ("반려", "Rejected"),
        "WITHDRAWN" => ("회수", "Withdrawn"),
        "WAITING" => ("차례 전", "Waiting"),
        "SKIPPED" => ("종료", "Skipped"),
        _ => return value.into(),
    };
    crate::ui::text(cx, words.0, words.1)
}
