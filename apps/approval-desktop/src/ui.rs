use gpui::{
    App, BoxShadow, ClickEvent, Div, ElementId, Global, Hsla, Image, ImageFormat, Img,
    SharedString, Stateful, Window, div, img, point, prelude::*, px, rgb, rgba,
};
use gpui_component::{Theme, ThemeMode, WindowExt};
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

#[path = "ui/catalog.rs"]
mod catalog;
pub use catalog::design_page;

gpui::actions!(workspace_dialog, [CycleDiscardChoice]);

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default)]
pub struct Preferences {
    pub dark: bool,
    pub english: bool,
    pub isu: bool,
    pub compact: bool,
}
impl Global for Preferences {}

#[derive(Clone, Copy)]
pub struct Palette {
    pub bg: Hsla,
    pub panel: Hsla,
    pub rail: Hsla,
    pub text: Hsla,
    pub muted: Hsla,
    pub line: Hsla,
    pub accent: Hsla,
    pub selected: Hsla,
    pub danger: Hsla,
}
impl Palette {
    fn for_preferences(prefs: Preferences) -> Self {
        let [bg, panel, rail, text, muted, line, danger] = if prefs.dark {
            [
                0x232629, 0x2a2d31, 0x191c1f, 0xf3f4f4, 0xb9bdc1, 0x4a4f54, 0xffa6a2,
            ]
        } else {
            [
                0xffffff, 0xffffff, 0xffffff, 0x000000, 0x000000, 0xd8dadc, 0x9f2520,
            ]
        };
        let (accent, selected) = match (prefs.dark, prefs.isu) {
            (false, false) => (0x294fb2, 0xebeff7),
            (false, true) => (0x00658e, 0xeaf1f4),
            (true, false) => (0xa7bcff, 0x353a46),
            (true, true) => (0x77cbed, 0x343c40),
        };
        Self {
            bg: rgb(bg).into(),
            panel: rgb(panel).into(),
            rail: rgb(rail).into(),
            text: rgb(text).into(),
            muted: rgb(muted).into(),
            line: rgb(line).into(),
            accent: rgb(accent).into(),
            selected: rgb(selected).into(),
            danger: rgb(danger).into(),
        }
    }
}

pub fn prefs(cx: &App) -> Preferences {
    cx.try_global::<Preferences>().copied().unwrap_or_default()
}
pub fn palette(cx: &App) -> Palette {
    Palette::for_preferences(prefs(cx))
}
pub fn row_height(cx: &App) -> gpui::Pixels {
    px(if prefs(cx).compact { 34. } else { 44. })
}
pub fn text(cx: &App, ko: &str, en: &str) -> String {
    if prefs(cx).english { en } else { ko }.to_owned()
}

pub fn date_time(cx: &App, iso: &str) -> String {
    format_timestamp(iso, prefs(cx).english)
}
fn format_timestamp(iso: &str, english: bool) -> String {
    let Ok(value) = chrono::DateTime::parse_from_rfc3339(iso) else {
        return iso.to_owned();
    };
    let seoul = chrono::FixedOffset::east_opt(9 * 3600).expect("KST offset");
    value
        .with_timezone(&seoul)
        .format(if english {
            "%b %-d, %Y, %H:%M"
        } else {
            "%Y. %-m. %-d. %H:%M"
        })
        .to_string()
}

fn pref_path() -> Option<PathBuf> {
    let filename = if std::env::var("AX_APPROVALS_PROFILE").as_deref() == Ok("benchmark") {
        "benchmark-display.json"
    } else {
        "display.json"
    };
    std::env::var_os("LOCALAPPDATA")
        .filter(|dir| !dir.is_empty())
        .map(|root| {
            PathBuf::from(root)
                .join("ISU")
                .join("Workspace")
                .join(filename)
        })
}
fn load_preferences(path: &Path) -> Preferences {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}
fn write_preferences(path: &Path, prefs: Preferences) -> io::Result<()> {
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    fs::create_dir_all(dir)?;
    let temp = dir.join(format!("{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        fs::write(&temp, serde_json::to_vec(&prefs)?)?;
        fs::rename(&temp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}
fn apply(prefs: Preferences, cx: &mut App) {
    let p = Palette::for_preferences(prefs);
    Theme::change(
        if prefs.dark {
            ThemeMode::Dark
        } else {
            ThemeMode::Light
        },
        None,
        cx,
    );
    let theme = Theme::global_mut(cx);
    theme.font_family = "Malgun Gothic".into();
    theme.font_size = px(15.);
    theme.radius = px(4.);
    theme.radius_lg = px(6.);
    theme.shadow = false;
    theme.background = p.panel;
    theme.foreground = p.text;
    theme.border = p.line;
    theme.input = rgb(if prefs.dark { 0x777f84 } else { 0x85898b }).into();
    theme.caret = p.accent;
    theme.ring = p.accent;
    theme.primary = p.text;
    theme.primary_foreground = p.bg;
    theme.secondary = p.selected;
    theme.secondary_foreground = p.text;
    theme.muted_foreground = p.muted;
    theme.list = p.bg;
    theme.list_active = p.selected;
    theme.sidebar = p.rail;
    theme.sidebar_foreground = p.text;
    theme.table = p.bg;
    theme.table_row_border = p.line;
    theme.popover = p.panel;
    theme.popover_foreground = p.text;
    theme.selection = p.accent.opacity(0.25);
    gpui_component::set_locale(if prefs.english { "en" } else { "ko" });
    cx.set_global(prefs);
    cx.refresh_windows();
}
/// Called once after gpui_component::init.
pub fn init(cx: &mut App) {
    cx.bind_keys([
        gpui::KeyBinding::new("tab", CycleDiscardChoice, Some("DiscardChoices")),
        gpui::KeyBinding::new("shift-tab", CycleDiscardChoice, Some("DiscardChoices")),
    ]);
    apply(
        pref_path()
            .map(|p| load_preferences(&p))
            .unwrap_or_default(),
        cx,
    );
}
pub fn set_preferences(dark: bool, english: bool, cx: &mut App) -> Result<(), String> {
    save_and_apply(
        Preferences {
            dark,
            english,
            ..prefs(cx)
        },
        cx,
    )
}
pub fn set_style(isu: bool, compact: bool, cx: &mut App) -> Result<(), String> {
    save_and_apply(
        Preferences {
            isu,
            compact,
            ..prefs(cx)
        },
        cx,
    )
}
fn save_and_apply(next: Preferences, cx: &mut App) -> Result<(), String> {
    apply(next, cx);
    pref_path()
        .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))
        .and_then(|path| write_preferences(&path, next))
        .map_err(|_| {
            text(
                cx,
                "현재 창에 적용했습니다. 설정을 저장하지 못했습니다.",
                "Applied to this window. Could not save your preference.",
            )
        })
}
/// Assets are embedded in the executable. Keep a decoded asset key across frames.
pub fn logo(width: f32) -> Img {
    static ART: OnceLock<Arc<Image>> = OnceLock::new();
    let source = ART.get_or_init(|| {
        Arc::new(Image::from_bytes(
            ImageFormat::Png,
            include_bytes!("../assets/isu-symbol.png").to_vec(),
        ))
    });
    img(source.clone())
        .w(px(width))
        .h(px(width * 20.42 / 37.82))
        .flex_shrink_0()
}

/// Neutral chrome works on both surfaces; the label inherits its parent's ink.
pub fn button(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    div()
        .id(id)
        .tab_index(0)
        .flex()
        .justify_center()
        .items_center()
        .flex_shrink_0()
        .min_h(px(36.))
        .px(px(12.))
        .py(px(4.))
        .rounded(px(4.))
        .border_1()
        .border_color(rgba(0x808080bb))
        .text_size(px(14.))
        .cursor_pointer()
        .hover(|s| s.bg(rgba(0x80808020)))
        .active(|s| s.bg(rgba(0x80808034)))
        .focus(|s| {
            s.shadow(vec![BoxShadow {
                color: rgb(0x0082ae).into(),
                offset: point(px(0.), px(0.)),
                blur_radius: px(0.),
                spread_radius: px(2.),
            }])
        })
        .child(label.into())
        .on_click(click)
}

pub fn confirm_discard(
    window: &mut Window,
    cx: &mut App,
    title: String,
    discard_label: String,
    discard: impl Fn(&mut Window, &mut App) + 'static,
) {
    if window.has_active_dialog(cx) {
        return;
    }
    let keep_focus = cx.focus_handle().tab_stop(true);
    let initial_focus = keep_focus.clone();
    let discard_focus = cx.focus_handle().tab_stop(true);
    let discard = std::rc::Rc::new(discard);
    window.open_dialog(cx, move |dialog, _, cx| {
        let keep = keep_focus.clone();
        let destructive = discard_focus.clone();
        let enter_target = discard_focus.clone();
        let click_discard = discard.clone();
        let key_discard = discard.clone();
        let keep_label = text(cx, "계속 편집", "Keep editing");
        let label = discard_label.clone();
        let danger = palette(cx).danger;
        dialog
            .title(title.clone())
            .close_button(false)
            .overlay_closable(false)
            .on_ok(move |_, win, cx| {
                let commit = enter_target.is_focused(win);
                win.close_dialog(cx);
                if commit {
                    key_discard(win, cx);
                }
                false
            })
            .footer(move |_, _, _, _| {
                let action = click_discard.clone();
                let first = keep.clone();
                let last = destructive.clone();
                vec![
                    div()
                        .flex()
                        .gap_2()
                        .key_context("DiscardChoices")
                        .on_action(move |_: &CycleDiscardChoice, win, _| {
                            if first.is_focused(win) {
                                last.focus(win);
                            } else {
                                first.focus(win);
                            }
                        })
                        .child(
                            button("keep-editing", keep_label.clone(), |_, win, cx| {
                                win.close_dialog(cx)
                            })
                            .track_focus(&keep),
                        )
                        .child(
                            button("discard-edits", label.clone(), move |_, win, cx| {
                                win.close_dialog(cx);
                                action(win, cx);
                            })
                            .track_focus(&destructive)
                            .text_color(danger),
                        ),
                ]
            })
    });
    initial_focus.focus(window);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn timestamps_use_seoul_time_and_preserve_date_only_values() {
        assert_eq!(
            format_timestamp("2026-11-28T21:30:00Z", false),
            "2026. 11. 29. 06:30"
        );
        assert_eq!(
            format_timestamp("2026-11-29T06:30:00+09:00", true),
            "Nov 29, 2026, 06:30"
        );
        assert_eq!(format_timestamp("2026-11-29", false), "2026-11-29");
    }
    #[test]
    fn all_text_pairs_pass_contrast_on_their_surfaces() {
        fn luminance(c: Hsla) -> f32 {
            let rgb = c.to_rgb();
            let linear = |v: f32| {
                if v <= 0.04045 {
                    v / 12.92
                } else {
                    ((v + 0.055) / 1.055).powf(2.4)
                }
            };
            linear(rgb.r) * 0.2126 + linear(rgb.g) * 0.7152 + linear(rgb.b) * 0.0722
        }
        for dark in [false, true] {
            for isu in [false, true] {
                let p = Palette::for_preferences(Preferences {
                    dark,
                    isu,
                    ..Default::default()
                });
                for ink in [p.text, p.muted, p.accent, p.danger] {
                    for surface in [p.bg, p.panel, p.rail, p.selected] {
                        let (a, b) = (luminance(ink), luminance(surface));
                        assert!((a.max(b) + 0.05) / (a.min(b) + 0.05) >= 4.5);
                    }
                }
            }
        }
    }
    #[test]
    fn legacy_preferences_use_default_brand_and_density() {
        let p: Preferences = serde_json::from_str(r#"{"dark":true,"english":false}"#).unwrap();
        assert!(p.dark && !p.english && !p.isu && !p.compact);
    }
    #[test]
    fn preferences_replace_and_bad_files_fall_back() {
        let dir = std::env::temp_dir().join(format!("isu-workspace-ui-{}", uuid::Uuid::new_v4()));
        let file = dir.join("display.json");
        assert_eq!(load_preferences(&file), Preferences::default());
        let choice = Preferences {
            dark: true,
            english: true,
            isu: true,
            compact: true,
        };
        write_preferences(&file, Preferences::default()).unwrap();
        write_preferences(&file, choice).unwrap();
        assert_eq!(load_preferences(&file), choice);
        fs::write(&file, b"{").unwrap();
        assert_eq!(load_preferences(&file), Preferences::default());
        fs::remove_file(&file).unwrap();
        fs::remove_dir(&dir).unwrap();
    }
}
