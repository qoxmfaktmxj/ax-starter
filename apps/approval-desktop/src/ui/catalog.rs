use super::{button, palette, text};
use crate::native::Client;
use gpui::{AnyView, App, Context, Div, Entity, FontWeight, Window, div, prelude::*, px};
use gpui_component::{
    WindowExt,
    input::{Input, InputState},
};
use std::time::Duration;

const COURSES: [(&str, &str); 4] = [
    ("서비스 기획", "Service planning"),
    ("데이터 분석", "Data analysis"),
    ("고객 응대", "Customer service"),
    ("프로젝트 관리", "Project management"),
];
fn course(n: usize, cx: &App) -> String {
    let (ko, en) = COURSES[n % COURSES.len()];
    format!(
        "ED-{:03}   {} {}",
        n + 1,
        text(cx, ko, en),
        n / COURSES.len() + 1
    )
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Area {
    Templates,
    Components,
    Access,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Example {
    Grids,
    Tabs,
    Settings,
    Picker,
    Review,
    Request,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Widget {
    Button,
    Field,
    Status,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Save {
    Ready,
    Saving,
    Saved,
}

fn permission_name(code: &str, cx: &App) -> String {
    let names = match code {
        "mail.use" => ("메일 송수신", "Send and receive mail"),
        "chat.use" => ("직원 채팅", "Employee chat"),
        "chat.retention.manage" => ("채팅 보관 설정", "Manage chat retention"),
        "emp.read" => ("사원 조회", "View employees"),
        "emp.create" => ("사원 추가", "Add employees"),
        "emp.update" => ("사원 수정", "Edit employees"),
        "emp.delete" => ("사원 삭제", "Delete employees"),
        "emp.export" => ("사원 명부 출력", "Export employee roster"),
        "org.manage" => ("인사/조직 기준정보 관리", "Manage HR and organization"),
        "file.upload" => ("첨부 업로드", "Upload attachments"),
        "file.download" => ("첨부 다운로드", "Download attachments"),
        "file.delete" => ("첨부 삭제", "Delete attachments"),
        "audit.read" => ("감사 기록 조회", "View audit log"),
        "education.draft" => ("교육 신청 초안", "Training drafts"),
        "education.submit" => ("교육 신청 상신", "Submit training requests"),
        "approval.policy.manage" => ("결재선 관리", "Manage approval policies"),
        "purchase.request" => ("구매요청 작성", "Create purchase requests"),
        "purchase.order.create" => ("발주 및 입고", "Purchase orders and receipts"),
        "approval.decide" => ("배정된 결재 처리", "Process assigned approvals"),
        _ => return code.to_owned(),
    };
    text(cx, names.0, names.1)
}
fn field_name(code: &str, cx: &App) -> String {
    let names = match code {
        "salary" => ("급여", "Salary"),
        "bank" => ("계좌", "Bank account"),
        "rrn" => ("주민등록번호", "National ID"),
        "evaluation" => ("평가", "Evaluation"),
        "contact" => ("연락처", "Contact details"),
        "family" => ("가족", "Family"),
        "discipline" => ("징계", "Discipline"),
        _ => return code.to_owned(),
    };
    text(cx, names.0, names.1)
}
fn scope_name(code: &str, cx: &App) -> String {
    let names = match code {
        "ALL" => ("전체 조직", "All organizations"),
        "ORG" => ("소속 조직", "My organization"),
        "ORG_TREE" => ("하위 조직", "Subordinate organizations"),
        "SELF" => ("본인", "Self"),
        "CUSTOM" => ("지정 범위", "Assigned scope"),
        _ => return code.to_owned(),
    };
    text(cx, names.0, names.1)
}
struct Catalog {
    client: Client,
    area: Area,
    example: Example,
    widget: Widget,
    side_layout: bool,
    count: usize,
    detail: usize,
    page: usize,
    page_size: usize,
    draft_size: usize,
    query: String,
    selected: Option<usize>,
    descending: bool,
    filter: Entity<InputState>,
    custom_title: Option<String>,
    title_edit: Entity<InputState>,
    picked: Option<usize>,
    request_course: Option<usize>,
    reason: Entity<InputState>,
    reviewing: bool,
    changed_only: bool,
    field: Entity<InputState>,
    save: Save,
    error: bool,
    error_title: bool,
}

pub fn design_page(client: Client, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| {
        let filter = cx.new(|cx| InputState::new(window, cx));
        let title_edit = cx.new(|cx| InputState::new(window, cx));
        let field = cx.new(|cx| InputState::new(window, cx));
        let reason = cx.new(|cx| InputState::new(window, cx).multi_line(true));
        cx.observe(&field, |_, _, cx| cx.notify()).detach();
        Catalog {
            client,
            area: Area::Templates,
            example: Example::Grids,
            widget: Widget::Button,
            side_layout: true,
            count: 1,
            detail: 0,
            page: 0,
            page_size: 10,
            draft_size: 10,
            query: String::new(),
            selected: None,
            descending: false,
            filter,
            custom_title: None,
            title_edit,
            picked: None,
            request_course: None,
            reason,
            reviewing: false,
            changed_only: true,
            field,
            save: Save::Ready,
            error: false,
            error_title: false,
        }
    })
    .into()
}

fn line(label: impl Into<String>, value: impl Into<String>, cx: &App) -> Div {
    let p = palette(cx);
    div()
        .flex()
        .items_start()
        .gap_3()
        .border_b_1()
        .border_color(p.line)
        .py_2()
        .child(
            div()
                .w(px(136.))
                .flex_shrink_0()
                .text_color(p.muted)
                .child(label.into()),
        )
        .child(div().flex_1().min_w_0().child(value.into()))
}
fn heading(s: impl Into<String>) -> Div {
    div()
        .font_weight(FontWeight::SEMIBOLD)
        .text_size(px(18.))
        .child(s.into())
}
fn flow() -> Div {
    div().flex().flex_wrap().items_center().gap_2()
}
fn stack() -> Div {
    div().flex().flex_col().gap_3().min_w_0()
}

impl Catalog {
    fn filtered(&self, cx: &App) -> Vec<usize> {
        let q = self.query.to_lowercase();
        let mut rows: Vec<_> = (0..24)
            .filter(|&n| course(n, cx).to_lowercase().contains(&q))
            .collect();
        if self.descending {
            rows.reverse();
        }
        rows
    }

    fn chooser(&mut self, request: bool, w: &mut Window, cx: &mut Context<Self>) {
        let current = if request {
            self.request_course
        } else {
            self.picked
        };
        let owner = cx.entity().downgrade();
        let picker = cx.new(|cx| {
            let search = cx.new(|cx| InputState::new(w, cx));
            cx.observe(&search, |_, _, cx| cx.notify()).detach();
            Picker {
                search,
                selection: current,
                owner,
                request,
            }
        });
        w.open_dialog(cx, move |dialog, _, cx| {
            dialog
                .title(text(cx, "교육 과정 찾기", "Find a course"))
                .child(picker.clone())
        });
    }

    fn samples(&mut self, cx: &mut Context<Self>) -> Div {
        let p = palette(cx);
        let mut nav = flow();
        for (i, (val, ko, en)) in [
            (Widget::Button, "저장 버튼", "Save button"),
            (Widget::Field, "입력 필드", "Text field"),
            (Widget::Status, "상태 배지", "Status labels"),
        ]
        .into_iter()
        .enumerate()
        {
            nav = nav.child(
                button(
                    ("widget", i),
                    text(cx, ko, en),
                    cx.listener(move |this, _, _, cx| {
                        this.widget = val;
                        cx.notify()
                    }),
                )
                .when(self.widget == val, |b| {
                    b.bg(p.selected).font_weight(FontWeight::SEMIBOLD)
                }),
            );
        }
        let mut section = stack().child(nav);
        match self.widget {
            Widget::Button => {
                section = section.child(heading(text(cx, "저장 상태", "Save states")));
                let label = match self.save {
                    Save::Ready => text(cx, "예시 저장", "Save example"),
                    Save::Saving => text(cx, "저장 중", "Saving"),
                    Save::Saved => text(cx, "저장 완료", "Saved"),
                };
                let mut sample = flow();
                sample = if self.save == Save::Saving {
                    sample.child(div().px_3().py_2().text_color(p.muted).child(label))
                } else {
                    sample.child(button(
                        "save-example",
                        label,
                        cx.listener(|this, _, _, cx| {
                            this.save = Save::Saving;
                            cx.notify();
                            let delay = cx.background_executor().timer(Duration::from_millis(400));
                            cx.spawn(async move |view, cx| {
                                delay.await;
                                let _ = view.update(cx, |this, cx| {
                                    this.save = Save::Saved;
                                    cx.notify()
                                });
                            })
                            .detach();
                        }),
                    ))
                };
                section.child(sample)
            }
            Widget::Field => {
                let invalid = self.field.read(cx).value().chars().count() > 20;
                section
                    .child(heading(text(cx, "사번", "Employee ID")))
                    .child(Input::new(&self.field))
                    .child(
                        div()
                            .text_color(if invalid { p.danger } else { p.muted })
                            .child(if invalid {
                                text(
                                    cx,
                                    "사번을 20자 이내로 입력하세요.",
                                    "Use 20 characters or fewer.",
                                )
                            } else {
                                text(cx, "최대 20자", "Up to 20 characters")
                            }),
                    )
            }
            Widget::Status => section
                .child(heading(text(cx, "사원 상태", "Employee status")))
                .child(line("ACTIVE", text(cx, "재직", "Active"), cx))
                .child(line("LEAVE", text(cx, "휴직", "On leave"), cx)),
        }
    }
    fn templates(&mut self, wide: bool, cx: &mut Context<Self>) -> Div {
        let p = palette(cx);
        let side = wide && self.side_layout;
        let mut nav = if side {
            stack().w(px(152.)).flex_shrink_0()
        } else {
            flow()
        };
        for (i, (item, ko, en)) in [
            (Example::Grids, "목록 배치", "Lists"),
            (Example::Tabs, "목록과 상세 탭", "List and detail tabs"),
            (Example::Settings, "입력 폼", "Form"),
            (Example::Picker, "선택 팝업", "Picker"),
            (Example::Review, "변경 비교", "Changes"),
            (Example::Request, "교육 신청서", "Training request"),
        ]
        .into_iter()
        .enumerate()
        {
            nav = nav.child(
                button(
                    ("example", i),
                    text(cx, ko, en),
                    cx.listener(move |this, _, _, cx| {
                        this.example = item;
                        cx.notify()
                    }),
                )
                .when(self.example == item, |b| {
                    b.bg(p.selected).font_weight(FontWeight::SEMIBOLD)
                }),
            );
        }
        let mut layout = flow().child(text(cx, "예시 메뉴 배치", "Example navigation"));
        for (id, left, ko, en) in [
            ("example-side", true, "A. 왼쪽", "A. Side"),
            ("example-top", false, "B. 상단", "B. Top"),
        ] {
            layout = layout.child(
                button(
                    id,
                    text(cx, ko, en),
                    cx.listener(move |this, _, _, cx| {
                        this.side_layout = left;
                        cx.notify()
                    }),
                )
                .when(self.side_layout == left, |b| {
                    b.bg(p.selected).font_weight(FontWeight::SEMIBOLD)
                }),
            );
        }
        let content = self.template_content(cx).flex_1();
        stack().child(layout).child(if side {
            div().flex().gap_5().child(nav).child(content)
        } else {
            stack().child(nav).child(content)
        })
    }
    fn template_content(&mut self, cx: &mut Context<Self>) -> Div {
        let p = palette(cx);
        let mut body = stack();
        match self.example {
            Example::Grids | Example::Tabs => {
                if self.example == Example::Grids {
                    let mut controls = flow().child(text(cx, "표 개수", "Tables"));
                    for n in 1..=4 {
                        controls = controls.child(
                            button(
                                ("layouts", n),
                                n.to_string(),
                                cx.listener(move |this, _, _, cx| {
                                    this.count = n;
                                    cx.notify()
                                }),
                            )
                            .when(self.count == n, |b| b.bg(p.selected)),
                        );
                    }
                    body = body.child(controls);
                }
                let title = self
                    .custom_title
                    .clone()
                    .unwrap_or_else(|| text(cx, "교육 과정", "Training courses"));
                body = body
                    .child(heading(title))
                    .child(text(cx, "과정명 또는 코드", "Course name or code"))
                    .child(
                        flow()
                            .child(
                                div()
                                    .min_w(px(160.))
                                    .flex_1()
                                    .child(Input::new(&self.filter)),
                            )
                            .child(button(
                                "search",
                                text(cx, "조회", "Search"),
                                cx.listener(|this, _, _, cx| {
                                    this.query = this.filter.read(cx).value().trim().to_owned();
                                    this.page = 0;
                                    this.selected = None;
                                    cx.notify()
                                }),
                            )),
                    );
                let rows = self.filtered(cx);
                if rows.is_empty() {
                    return body.child(text(
                        cx,
                        "일치하는 과정이 없습니다.",
                        "No matching courses.",
                    ));
                }
                let pages = rows.len().div_ceil(self.page_size);
                self.page = self.page.min(pages - 1);
                let mut list = div()
                    .flex()
                    .flex_col()
                    .border_t_1()
                    .border_color(p.line)
                    .child(flow().child(button(
                        "sort",
                        text(cx, "과정 코드 정렬", "Sort by course code"),
                        cx.listener(|this, _, _, cx| {
                            this.descending = !this.descending;
                            this.page = 0;
                            cx.notify()
                        }),
                    )));
                for &n in rows
                    .iter()
                    .skip(self.page * self.page_size)
                    .take(self.page_size)
                {
                    list = list.child(
                        div()
                            .id(("course", n))
                            .tab_index(0)
                            .min_h(super::row_height(cx))
                            .px_2()
                            .flex()
                            .items_center()
                            .border_b_1()
                            .border_color(p.line)
                            .when(self.selected == Some(n), |d| d.bg(p.selected))
                            .hover(|d| d.bg(p.selected))
                            .focus(|d| d.border_color(p.accent))
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.selected = Some(n);
                                cx.notify()
                            }))
                            .child(course(n, cx)),
                    );
                }
                body = body.child(list);
                if pages > 1 {
                    let mut pager = flow();
                    if self.page > 0 {
                        pager = pager.child(button(
                            "prev",
                            text(cx, "이전", "Previous"),
                            cx.listener(|this, _, _, cx| {
                                this.page -= 1;
                                this.selected = None;
                                cx.notify()
                            }),
                        ))
                    }
                    pager = pager.child(format!("{} / {}", self.page + 1, pages));
                    if self.page + 1 < pages {
                        pager = pager.child(button(
                            "next",
                            text(cx, "다음", "Next"),
                            cx.listener(|this, _, _, cx| {
                                this.page += 1;
                                this.selected = None;
                                cx.notify()
                            }),
                        ))
                    }
                    body = body.child(pager)
                }
                if self.count > 1 || self.example == Example::Tabs {
                    let Some(chosen) = self.selected else {
                        return body.child(text(
                            cx,
                            "상세를 볼 과정을 선택하세요.",
                            "Select a course to view its details.",
                        ));
                    };
                    let names = [
                        text(cx, "교육 일정", "Schedule"),
                        text(cx, "신청자", "Applicants"),
                        text(cx, "준비 자료", "Materials"),
                    ];
                    if self.example == Example::Tabs {
                        let mut tabs = flow();
                        for (i, name) in names.iter().enumerate() {
                            tabs = tabs.child(
                                button(
                                    ("details", i),
                                    name.clone(),
                                    cx.listener(move |this, _, _, cx| {
                                        this.detail = i;
                                        cx.notify()
                                    }),
                                )
                                .when(self.detail == i, |b| b.bg(p.selected)),
                            )
                        }
                        body = body.child(tabs);
                    }
                    for (i, name) in names.iter().enumerate() {
                        if (self.example == Example::Tabs && i != self.detail)
                            || (self.example == Example::Grids && i + 2 > self.count)
                        {
                            continue;
                        }
                        let mut panel = stack().child(heading(name.clone()));
                        match i {
                            0 => {
                                panel = panel
                                    .child(line("01", text(cx, "오전 강의", "Morning lecture"), cx))
                                    .child(line(
                                        "02",
                                        text(cx, "오후 실습", "Afternoon workshop"),
                                        cx,
                                    ))
                            }
                            1 => {
                                for (j, letter) in ["A", "B"].into_iter().enumerate() {
                                    panel = panel.child(line(
                                        format!("ED-{:03}-{}", chosen + 1, j + 1),
                                        format!(
                                            "{} {letter}",
                                            text(cx, "가상 신청자", "Sample applicant")
                                        ),
                                        cx,
                                    ))
                                }
                            }
                            _ => {
                                panel = panel.child(line(
                                    text(cx, "안내", "Guide"),
                                    format!(
                                        "{} / {}",
                                        course(chosen, cx),
                                        text(cx, "안내서", "Handbook")
                                    ),
                                    cx,
                                ))
                            }
                        }
                        body = body.child(panel)
                    }
                }
                body
            }
            Example::Settings => {
                let mut sizes = flow().child(text(cx, "페이지당 행 수", "Rows per page"));
                for n in [10, 20, 50] {
                    sizes = sizes.child(
                        button(
                            ("page-size", n),
                            n.to_string(),
                            cx.listener(move |this, _, _, cx| {
                                this.draft_size = n;
                                cx.notify()
                            }),
                        )
                        .when(n == self.draft_size, |b| b.bg(p.selected)),
                    )
                }
                body = body
                    .child(heading(text(
                        cx,
                        "템플릿 표시 설정",
                        "Template display settings",
                    )))
                    .child(text(cx, "목록 제목", "List title"))
                    .child(Input::new(&self.title_edit))
                    .child(sizes)
                    .child(flow().child(button(
                        "apply-template",
                        text(cx, "목록에 적용", "Apply to list"),
                        cx.listener(|this, _, _, cx| {
                            let v = this.title_edit.read(cx).value().trim().to_owned();
                            this.error_title = v.is_empty() || v.chars().count() > 35;
                            if !this.error_title {
                                this.custom_title = Some(v);
                                this.page_size = this.draft_size;
                                this.page = 0;
                                this.selected = None;
                                this.example = Example::Grids;
                            }
                            cx.notify()
                        }),
                    )));
                if self.error_title {
                    body = body.child(div().text_color(p.danger).child(text(
                        cx,
                        "목록 제목을 1~35자로 입력하세요.",
                        "Enter a list title of 1 to 35 characters.",
                    )))
                }
                body
            }
            Example::Review => {
                body = body
                    .child(heading(text(
                        cx,
                        "교육 운영 계획 변경 전후",
                        "Training plan changes",
                    )))
                    .child(flow().child(button(
                        "changed",
                        if self.changed_only {
                            text(cx, "전체 항목 보기", "Show all fields")
                        } else {
                            text(cx, "변경 항목만 보기", "Show changed fields only")
                        },
                        cx.listener(|this, _, _, cx| {
                            this.changed_only = !this.changed_only;
                            cx.notify()
                        }),
                    )));
                let before = text(cx, "현재 값", "Current");
                let after = text(cx, "변경안", "Proposed");
                if !self.changed_only {
                    body = body.child(line(text(cx, "과정", "Course"), course(0, cx), cx))
                }
                body.child(line(
                    text(cx, "교육 장소", "Venue"),
                    format!("{before}  A     {after}  B"),
                    cx,
                ))
                .child(line(
                    text(cx, "정원", "Capacity"),
                    format!("{before}  12     {after}  16"),
                    cx,
                ))
            }
            Example::Picker => {
                let selected = self
                    .picked
                    .map(|n| course(n, cx))
                    .unwrap_or_else(|| text(cx, "미선택", "None selected"));
                body.child(line(
                    text(cx, "선택한 과정", "Selected course"),
                    selected,
                    cx,
                ))
                .child(flow().child(button(
                    "open-picker",
                    text(cx, "과정 찾기", "Find course"),
                    cx.listener(|this, _, w, cx| this.chooser(false, w, cx)),
                )))
            }
            Example::Request => {
                let selected = self
                    .request_course
                    .map(|n| course(n, cx))
                    .unwrap_or_else(|| text(cx, "미선택", "None selected"));
                body = body
                    .child(heading(text(cx, "교육 신청서", "Training request form")))
                    .child(line(text(cx, "교육 과정", "Training course"), selected, cx));
                if self.reviewing {
                    body.child(line(
                        text(cx, "신청 사유", "Reason for request"),
                        self.reason.read(cx).value().to_string(),
                        cx,
                    ))
                    .child(flow().child(button(
                        "edit-example",
                        text(cx, "다시 수정", "Edit again"),
                        cx.listener(|this, _, _, cx| {
                            this.reviewing = false;
                            cx.notify()
                        }),
                    )))
                } else {
                    body = body
                        .child(flow().child(button(
                            "request-picker",
                            text(cx, "과정 찾기", "Find course"),
                            cx.listener(|this, _, w, cx| this.chooser(true, w, cx)),
                        )))
                        .child(text(cx, "신청 사유", "Reason for request"))
                        .child(Input::new(&self.reason).h(px(85.)))
                        .child(flow().child(button(
                            "review-example",
                            text(cx, "검토하기", "Review request"),
                            cx.listener(|this, _, _, cx| {
                                this.error = this.request_course.is_none()
                                    || this.reason.read(cx).value().trim().is_empty();
                                this.reviewing = !this.error;
                                cx.notify()
                            }),
                        )));
                    if self.error {
                        body = body.child(div().text_color(p.danger).child(text(
                            cx,
                            "교육 과정과 사유를 입력하세요.",
                            "Choose a course and enter your reason.",
                        )))
                    }
                    body
                }
            }
        }
    }
}
impl gpui::Render for Catalog {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = palette(cx);
        let mut tabs = flow();
        for (i, (mode, ko, en)) in [
            (Area::Templates, "화면 템플릿", "Screen templates"),
            (Area::Components, "컴포넌트", "Components"),
            (Area::Access, "내 권한", "My permissions"),
        ]
        .into_iter()
        .enumerate()
        {
            tabs = tabs.child(
                button(
                    ("design-tab", i),
                    text(cx, ko, en),
                    cx.listener(move |this, _, _, cx| {
                        this.area = mode;
                        cx.notify()
                    }),
                )
                .when(self.area == mode, |b| {
                    b.bg(p.selected).font_weight(FontWeight::SEMIBOLD)
                }),
            );
        }
        let mut page = div()
            .id("design-page")
            .size_full()
            .overflow_y_scroll()
            .p_5()
            .flex()
            .flex_col()
            .gap_4()
            .text_color(p.text)
            .bg(p.bg)
            .child(tabs);
        let example = match self.area {
            Area::Templates => self.templates(window.viewport_size().width >= px(1050.), cx),
            Area::Components => self.samples(cx),
            Area::Access => {
                let mut content = stack()
                    .child(heading(text(
                        cx,
                        "현재 계정의 권한",
                        "Current account permissions",
                    )))
                    .child(line(
                        text(cx, "조회 범위", "Access scope"),
                        scope_name(&self.client.me.data_scope, cx),
                        cx,
                    ));
                let mut fields: Vec<_> = self.client.me.fields.iter().collect();
                fields.sort_by_key(|(key, _)| *key);
                for (key, grant) in fields {
                    let mut ops = Vec::new();
                    if grant.read {
                        ops.push(text(cx, "조회", "Read"))
                    }
                    if grant.write {
                        ops.push(text(cx, "수정", "Write"))
                    }
                    if grant.export {
                        ops.push(text(cx, "출력", "Export"))
                    }
                    content = content.child(line(
                        field_name(key, cx),
                        if ops.is_empty() {
                            text(cx, "제한", "Restricted")
                        } else {
                            ops.join(" / ")
                        },
                        cx,
                    ));
                }
                let mut grants = self.client.me.permissions.clone();
                grants.sort();
                content
                    .child(heading(text(
                        cx,
                        "사용할 수 있는 기능",
                        "Available actions",
                    )))
                    .children(
                        grants
                            .into_iter()
                            .map(|v| line(permission_name(&v, cx), v, cx)),
                    )
            }
        };
        if self.area != Area::Access {
            page = page.child(div().text_color(p.muted).child(text(
                cx,
                "교육 업무 예시 데이터입니다.",
                "Sample training data.",
            )))
        }
        page.child(example)
    }
}

struct Picker {
    search: Entity<InputState>,
    selection: Option<usize>,
    owner: gpui::WeakEntity<Catalog>,
    request: bool,
}
impl gpui::Render for Picker {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let p = palette(cx);
        let q = self.search.read(cx).value().trim().to_lowercase();
        let mut list = div()
            .id("picker-list")
            .h(px(230.))
            .overflow_y_scroll()
            .flex()
            .flex_col();
        let mut matches = 0;
        for n in (0..24).filter(|n| course(*n, cx).to_lowercase().contains(&q)) {
            matches += 1;
            list = list.child(
                button(
                    ("pick", n),
                    course(n, cx),
                    cx.listener(move |this, _, _, cx| {
                        this.selection = Some(n);
                        cx.notify()
                    }),
                )
                .when(self.selection == Some(n), |b| {
                    b.bg(p.selected).font_weight(FontWeight::SEMIBOLD)
                }),
            );
        }
        if matches == 0 {
            list = list.child(text(cx, "검색 결과가 없습니다.", "No results."))
        }
        let mut actions = flow().child(button(
            "cancel-pick",
            text(cx, "취소", "Cancel"),
            |_, w, cx| w.close_dialog(cx),
        ));
        if let Some(n) = self.selection {
            actions = actions.child(button(
                "apply-pick",
                text(cx, "선택 적용", "Apply selection"),
                cx.listener(move |this, _, w, cx| {
                    let _ = this.owner.update(cx, |owner, cx| {
                        if this.request {
                            owner.request_course = Some(n);
                            owner.error = false
                        } else {
                            owner.picked = Some(n)
                        }
                        cx.notify()
                    });
                    w.close_dialog(cx);
                }),
            ));
        }
        stack()
            .child(text(cx, "과정 검색", "Search courses"))
            .child(Input::new(&self.search))
            .child(list)
            .child(actions)
    }
}
