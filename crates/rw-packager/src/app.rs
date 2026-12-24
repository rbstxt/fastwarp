//! FastWarp Packager page (port of TurboWarp Packager's Svelte UI to egui).
//!
//! Derived from TurboWarp/packager 33ff9ff (MPL-2.0): `src/p4/P4.svelte`,
//! `PackagerOptions.svelte`, `SelectProject.svelte`, `Section.svelte`, `Button.svelte`,
//! `Progress.svelte`, `Modals.svelte`, `Downloads.svelte`, `ImageInput.svelte`,
//! `ColorPicker.svelte`, `DropArea.svelte`, `SelectTheme.svelte`, `SelectLocale.svelte`.
//! Changes: rewritten as a native egui page; rows/cards are drawn from the upstream CSS
//! values; data comes from `window.fastwarpPackager` events instead of Svelte stores.

use std::collections::HashMap;

use egui::{
    Align2, Color32, CornerRadius, CursorIcon, Frame, Id, Layout, Margin, Rect, Sense, Shadow,
    Stroke, StrokeKind, TextureHandle, TextureOptions, Ui, Vec2, pos2, vec2,
};
use rw_theme::text::{self, Overflow, TextStyle};
use serde_json::Value;

use crate::bridge;
use crate::controls::{
    self, BoxKind, COLOR_INPUT_HEIGHT, COLOR_INPUT_WIDTH, INPUT_HEIGHT, SELECT_HEIGHT, Token,
    complex_tokens,
};
use crate::i18n;
use crate::options::{
    self, JsNumber, Options, extract_project_id, is_valid_url, valid_app_id, valid_cloud_host,
    valid_package_name, valid_version,
};
use crate::platform;
use crate::widgets::{self, Colors, Flow};

const APP_NAME: &str = "FastWarp Packager";
const DEFAULT_DOC_TITLE: &str =
    "FastWarp Packager - Convert Scratch projects to HTML, EXE, and more";
const EMBEDDING_DOC: &str = "https://docs.turbowarp.org/embedding";
const FEEDBACK_SCRATCH: &str = "https://scratch.mit.edu/users/GarboMuffin/#comments";
const FEEDBACK_GITHUB: &str = "https://github.com/rbstxt/fastwarp/issues";
const SOURCE_CODE: &str = "https://github.com/rbstxt/fastwarp";
const PRIVACY_POLICY: &str = "https://turbowarp.org/privacy.html";
const DOCUMENTATION: &str = "https://docs.turbowarp.org/packager";

// Section border-top accents (`src/p4/PackagerOptions.svelte`).
const ACCENT_INTRO: Color32 = Color32::from_rgb(0xff, 0x4c, 0x4c);
const ACCENT_SELECT: Color32 = Color32::from_rgb(0x4c, 0x97, 0xff);
const ACCENT_RUNTIME: Color32 = Color32::from_rgb(0xff, 0xab, 0x19);
const ACCENT_PLAYER: Color32 = Color32::from_rgb(0x99, 0x66, 0xff);
const ACCENT_INPUT: Color32 = Color32::from_rgb(0x4c, 0xbf, 0xe6);
const ACCENT_CLOUD: Color32 = Color32::from_rgb(0xff, 0x8c, 0x1a);
const ACCENT_ADVANCED: Color32 = Color32::from_rgb(0xff, 0x66, 0x80);
const ACCENT_ENVIRONMENT: Color32 = Color32::from_rgb(0x0f, 0xbd, 0x8c);
const ACCENT_APP: Color32 = Color32::from_rgb(0xff, 0x66, 0x1a);
const ACCENT_STEAMWORKS: Color32 = Color32::from_rgb(0x13, 0x6c, 0x9f);
const SECONDARY_BUTTON: Color32 = Color32::from_rgb(0x0f, 0xbd, 0x8c);
const DANGER_BUTTON: Color32 = Color32::from_rgb(0xff, 0x8c, 0x1a);

/// `width: 50px` of the number inputs, with their padding and border.
const NUMBER_WIDTH: f32 = 50.0 + controls::INPUT_CHROME;
const OPTION_MARGIN: f32 = 4.0;
const GROUP_MARGIN: f32 = 12.0;
const OPTIONS_P_MARGIN: f32 = 8.0;
const MARGIN_COLLAPSE: f32 = 12.0;

#[derive(Clone, Debug)]
struct ProjectInfo {
    project_id: Option<String>,
    unique_id: String,
    title: String,
    cloud_variables: Vec<String>,
    stored_config: bool,
    uses_steamworks: bool,
}

#[derive(Clone, Default)]
struct ProgressInfo {
    visible: bool,
    value: f32,
    text: String,
}

#[derive(Clone)]
struct ResultInfo {
    filename: String,
    size: f64,
    /// Non-null only when the result is a zip, matching upstream's ChromeOS workaround.
    _is_zip: bool,
}

#[derive(Default)]
struct ImageSlot {
    name: Option<String>,
    width: u32,
    height: u32,
    texture: Option<TextureHandle>,
}

impl ImageSlot {
    fn is_set(&self) -> bool {
        self.name.is_some()
    }
    fn size(&self) -> Vec2 {
        self.texture
            .as_ref()
            .map(|texture| {
                let [w, h] = texture.size();
                vec2(w as f32, h as f32)
            })
            .unwrap_or_else(|| vec2(self.width as f32, self.height as f32))
    }
}

#[derive(Default)]
struct ImageSlots {
    icon: ImageSlot,
    cursor: ImageSlot,
    loading: ImageSlot,
}

impl ImageSlots {
    fn clear(&mut self) {
        self.icon = ImageSlot::default();
        self.cursor = ImageSlot::default();
        self.loading = ImageSlot::default();
    }
    fn get(&self, slot: &str) -> &ImageSlot {
        match slot {
            "icon" => &self.icon,
            "cursor" => &self.cursor,
            _ => &self.loading,
        }
    }
    fn get_mut(&mut self, slot: &str) -> &mut ImageSlot {
        match slot {
            "icon" => &mut self.icon,
            "cursor" => &mut self.cursor,
            _ => &mut self.loading,
        }
    }
}

#[derive(Clone, Debug)]
enum SelectTarget {
    Theme,
    Locale,
    CloudMode,
    CloudVariable(String),
    WindowMode,
    EscapeBehavior,
    WindowControls,
    SteamOnError,
}

#[derive(Clone)]
struct SelectInfo {
    id: String,
    anchor: Rect,
    options: Vec<(String, String)>,
    selected: String,
    target: SelectTarget,
}

#[derive(Clone, Debug)]
enum ColorTarget {
    Background,
    Foreground,
    Accent,
    VariableColor,
    ListColor,
}

#[derive(Clone)]
struct ColorPopup {
    id: String,
    target: ColorTarget,
    anchor: Rect,
    h: f32,
    s: f32,
    v: f32,
    hex_draft: String,
}

pub struct PackagerPage {
    locale: String,
    theme_pref: String,
    system_dark: bool,
    dark: bool,
    project: Option<ProjectInfo>,
    options: Options,
    defaults: Options,
    images: ImageSlots,
    project_mode: String,
    project_id: String,
    project_id_url: String,
    project_url: String,
    open_other_env: bool,
    open_advanced: bool,
    progress: ProgressInfo,
    result: Option<ResultInfo>,
    modal_error: Option<String>,
    drag_over: bool,
    open_select: Option<String>,
    select_info: Option<SelectInfo>,
    open_color: Option<ColorPopup>,
    drafts: HashMap<String, String>,
    dirty_options: bool,
    a11y_scroll: Option<f32>,
    last_scroll: f32,
    max_scroll: f32,
    last_title: String,
    number_scratch: String,
}

impl PackagerPage {
    pub fn new(ctx: &egui::Context) -> Self {
        rw_theme::fonts::install_ui_only(ctx);
        let locale = i18n::detect_initial_locale();
        platform::set_language(&locale);
        i18n::set_repaint_ctx(ctx.clone());
        bridge::set_repaint_ctx(ctx.clone());
        i18n::ensure_locale(&locale);
        let theme_pref = platform::initial_theme_preference();
        let system_dark = platform::system_dark();
        let dark = match theme_pref.as_str() {
            "dark" => true,
            "light" => false,
            _ => system_dark,
        };
        apply_style(ctx, dark);
        platform::set_root_theme(dark);
        platform::set_document_title(DEFAULT_DOC_TITLE);
        Self {
            locale,
            theme_pref,
            system_dark,
            dark,
            project: None,
            options: Options::default(),
            defaults: Options::default(),
            images: ImageSlots::default(),
            project_mode: "id".into(),
            project_id: "60917032".into(),
            project_id_url: "https://scratch.mit.edu/projects/60917032".into(),
            project_url: String::new(),
            open_other_env: false,
            open_advanced: false,
            progress: ProgressInfo::default(),
            result: None,
            modal_error: None,
            drag_over: false,
            open_select: None,
            select_info: None,
            open_color: None,
            drafts: HashMap::new(),
            dirty_options: false,
            a11y_scroll: None,
            last_scroll: 0.0,
            max_scroll: 0.0,
            last_title: DEFAULT_DOC_TITLE.into(),
            number_scratch: String::new(),
        }
    }

    pub fn clear_color(&self) -> [f32; 4] {
        Colors::new(self.dark).page.to_normalized_gamma_f32()
    }

    fn tr(&self, key: &str) -> String {
        i18n::t(&self.locale, key)
    }

    fn trf(&self, key: &str, pairs: &[(&str, &str)]) -> String {
        i18n::tr(&self.locale, key, pairs)
    }

    fn desired_title(&self) -> String {
        match &self.project {
            Some(project) if !self.options.app.window_title.is_empty() => {
                format!("{} - {APP_NAME}", self.options.app.window_title)
            }
            _ => DEFAULT_DOC_TITLE.to_owned(),
        }
    }

    fn mark_options_changed(&mut self) {
        self.dirty_options = true;
        if self.result.is_some() {
            self.result = None;
        }
        if self.progress.visible {
            bridge::cancel();
            self.progress = ProgressInfo::default();
        }
    }

    fn reset_selection_state(&mut self) {
        self.project = None;
        self.result = None;
        self.progress = ProgressInfo::default();
        self.images.clear();
        self.drafts.clear();
        self.open_select = None;
        self.select_info = None;
        self.open_color = None;
        self.dirty_options = false;
    }

    fn clear_for_project_load(&mut self) {
        self.reset_selection_state();
        self.modal_error = None;
        self.drag_over = false;
    }

    // ---------------------------------------------------------------- events

    fn drain_events(&mut self, ctx: &egui::Context) {
        for json in bridge::drain_events() {
            let Ok(value) = serde_json::from_str::<Value>(&json) else {
                continue;
            };
            let event_type = value.get("type").and_then(Value::as_str).unwrap_or("");
            match event_type {
                "project" => self.on_project_event(&value),
                "project-cleared" => {
                    self.clear_for_project_load();
                    self.last_scroll = 0.0;
                }
                "progress" => {
                    self.progress.visible = value
                        .get("visible")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    self.progress.value = value
                        .get("value")
                        .and_then(Value::as_f64)
                        .unwrap_or(0.0)
                        .clamp(0.0, 1.0) as f32;
                    self.progress.text = value
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                }
                "image" => self.on_image_event(&value, ctx),
                "result" => {
                    self.result = Some(ResultInfo {
                        filename: value
                            .get("filename")
                            .and_then(Value::as_str)
                            .unwrap_or("project.html")
                            .to_owned(),
                        size: value.get("size").and_then(Value::as_f64).unwrap_or(0.0),
                        _is_zip: value
                            .get("filename")
                            .and_then(Value::as_str)
                            .is_some_and(|name| name.ends_with(".zip")),
                    });
                }
                "result-cleared" => self.result = None,
                "options" => {
                    if let Some(options) = value.get("options").cloned() {
                        self.on_imported_options(options);
                    }
                }
                "error" => {
                    let message = value
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    if !message.is_empty() {
                        self.modal_error = Some(message);
                    }
                }
                "drag" => {
                    self.drag_over = value.get("over").and_then(Value::as_bool).unwrap_or(false);
                }
                _ => {}
            }
        }
    }

    fn on_project_event(&mut self, value: &Value) {
        let project_id = match value.get("projectId") {
            Some(Value::String(id)) if !id.is_empty() => Some(id.clone()),
            Some(Value::Number(number)) => Some(number.to_string()),
            _ => None,
        };
        let unique_id = value
            .get("uniqueId")
            .and_then(Value::as_str)
            .unwrap_or("#unknown")
            .to_owned();
        let title = value
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let cloud_variables: Vec<String> = value
            .get("cloudVariables")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let stored_config = value
            .get("storedConfig")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let uses_steamworks = value
            .get("usesSteamworks")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let computed_defaults =
            Options::project_defaults(project_id.as_deref(), &unique_id, &title, &cloud_variables);
        let defaults = value
            .get("defaults")
            .cloned()
            .and_then(|defaults| Options::from_value(defaults).ok())
            .unwrap_or(computed_defaults.clone());
        let mut options = value
            .get("options")
            .cloned()
            .and_then(|options| Options::from_value(options).ok())
            .unwrap_or_else(|| defaults.clone());
        options.normalize_legacy();

        self.images.clear();
        self.drafts.clear();
        self.result = None;
        self.progress = ProgressInfo::default();
        self.modal_error = None;
        self.open_select = None;
        self.select_info = None;
        self.open_color = None;
        self.dirty_options = false;
        self.drag_over = false;
        self.open_other_env = options::other_environments_initially_open(&options.target);
        self.open_advanced = options.has_advanced_open(&defaults);
        self.project = Some(ProjectInfo {
            project_id,
            unique_id,
            title,
            cloud_variables,
            stored_config,
            uses_steamworks,
        });
        self.options = options;
        self.defaults = defaults;
    }

    fn on_image_event(&mut self, value: &Value, ctx: &egui::Context) {
        let slot_name = value
            .get("slot")
            .and_then(Value::as_str)
            .unwrap_or("icon")
            .to_owned();
        let name = value.get("name").and_then(Value::as_str).map(str::to_owned);
        let Some(name) = name.filter(|name| !name.is_empty()) else {
            *self.images.get_mut(&slot_name) = ImageSlot::default();
            return;
        };
        let width = value.get("width").and_then(Value::as_u64).unwrap_or(0) as u32;
        let height = value.get("height").and_then(Value::as_u64).unwrap_or(0) as u32;
        let png_b64 = value.get("png").and_then(Value::as_str).unwrap_or("");
        let texture = decode_png_texture(ctx, &format!("packager-image-{slot_name}"), png_b64);
        let (decoded_w, decoded_h) = texture
            .as_ref()
            .map(|texture| {
                let [w, h] = texture.size();
                (w as u32, h as u32)
            })
            .unwrap_or((width, height));
        *self.images.get_mut(&slot_name) = ImageSlot {
            name: Some(name),
            width: decoded_w,
            height: decoded_h,
            texture,
        };
    }

    fn on_imported_options(&mut self, value: Value) {
        let Ok(options) = self.defaults.merge_imported(value) else {
            return;
        };
        if options.uses_unsafe_options()
            && !bridge::confirm(&self.tr("options.confirmImportUnsafe"))
        {
            return;
        }
        self.result = None;
        if self.progress.visible {
            bridge::cancel();
            self.progress = ProgressInfo::default();
        }
        self.options = options;
        self.drafts.clear();
        self.dirty_options = true;
    }

    fn apply_select(&mut self, ctx: &egui::Context, target: SelectTarget, value: String) {
        match target {
            SelectTarget::Theme => {
                self.theme_pref = value.clone();
                platform::persist_theme(&value);
                self.system_dark = platform::system_dark();
                let dark = match self.theme_pref.as_str() {
                    "dark" => true,
                    "light" => false,
                    _ => self.system_dark,
                };
                if dark != self.dark {
                    self.dark = dark;
                    apply_style(ctx, dark);
                    platform::set_root_theme(dark);
                }
            }
            SelectTarget::Locale => {
                if i18n::is_known(&value) {
                    self.locale = value.clone();
                    platform::persist_locale(&value);
                    platform::set_language(&value);
                    i18n::ensure_locale(&value);
                }
            }
            SelectTarget::CloudMode => {
                self.options.cloud_variables.mode = value;
                self.mark_options_changed();
            }
            SelectTarget::CloudVariable(variable) => {
                self.options.cloud_variables.custom.insert(variable, value);
                self.mark_options_changed();
            }
            SelectTarget::WindowMode => {
                self.options.app.window_mode = value;
                self.mark_options_changed();
            }
            SelectTarget::EscapeBehavior => {
                self.options.app.escape_behavior = value;
                self.mark_options_changed();
            }
            SelectTarget::WindowControls => {
                self.options.app.window_controls = value;
                self.mark_options_changed();
            }
            SelectTarget::SteamOnError => {
                self.options.steamworks.on_error = value;
                self.mark_options_changed();
            }
        }
        ctx.request_repaint();
    }

    fn apply_color_target(&mut self, target: &ColorTarget, hex: &str) {
        match target {
            ColorTarget::Background => self.options.appearance.background = hex.to_owned(),
            ColorTarget::Foreground => self.options.appearance.foreground = hex.to_owned(),
            ColorTarget::Accent => self.options.appearance.accent = hex.to_owned(),
            ColorTarget::VariableColor => self.options.monitors.variable_color = hex.to_owned(),
            ColorTarget::ListColor => self.options.monitors.list_color = hex.to_owned(),
        }
        self.mark_options_changed();
    }

    // ---------------------------------------------------------------- keys

    fn handled_scroll_keys(&mut self, ctx: &egui::Context) {
        if ctx.text_edit_focused() {
            rw_theme::a11y::drain_keys();
            return;
        }
        let keys = rw_theme::a11y::take_keys_for(&["packager."]);
        if keys.is_empty() {
            return;
        }
        if self.modal_error.is_some() || self.open_color.is_some() || self.open_select.is_some() {
            return;
        }
        let current = self.last_scroll;
        let page = (self.max_scroll * 0.9).max(80.0);
        for key in keys {
            let next = match key.key {
                "ArrowDown" => current + 40.0,
                "ArrowUp" => current - 40.0,
                "PageDown" => current + page,
                "PageUp" => current - page,
                "Home" => 0.0,
                "End" => self.max_scroll,
                _ => continue,
            };
            self.a11y_scroll = Some(next.clamp(0.0, self.max_scroll.max(current)));
            ctx.request_repaint();
        }
    }

    fn handle_escape(&mut self, ctx: &egui::Context) {
        if !ctx.input(|input| input.key_pressed(egui::Key::Escape)) {
            return;
        }
        if self.modal_error.is_some() {
            self.modal_error = None;
        } else if self.open_color.is_some() {
            self.open_color = None;
        } else if self.open_select.is_some() {
            self.open_select = None;
            self.select_info = None;
        }
    }

    // ---------------------------------------------------------------- frame

    pub fn show(&mut self, ui: &mut Ui) {
        let ctx = ui.ctx().clone();
        self.system_dark = platform::system_dark();
        let dark = match self.theme_pref.as_str() {
            "dark" => true,
            "light" => false,
            _ => self.system_dark,
        };
        if dark != self.dark {
            self.dark = dark;
            apply_style(&ctx, dark);
            platform::set_root_theme(dark);
        }
        self.drain_events(&ctx);
        self.handle_escape(&ctx);
        self.handled_scroll_keys(&ctx);

        let colors = Colors::new(self.dark);
        let area = ui.available_rect_before_wrap();
        ui.painter().rect_filled(area, 0.0, colors.page);

        let mut scroll_area = egui::ScrollArea::vertical()
            .id_salt("packager-scroll")
            .auto_shrink([false; 2]);
        if let Some(offset) = self.a11y_scroll.take() {
            scroll_area = scroll_area.vertical_scroll_offset(offset);
        }
        let output = scroll_area.show(ui, |ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            self.page_body(ui, &colors);
        });
        self.last_scroll = output.state.clamped_offset().y;
        self.max_scroll = (output.content_size.y - output.inner_rect.height()).max(0.0);

        self.show_select_popup(&ctx, &colors);
        self.show_color_popup(&ctx, &colors);
        if self.modal_error.is_some() {
            self.show_modal(&ctx, &colors);
        }

        if self.dirty_options && self.project.is_some() {
            let json = self.options.to_json();
            bridge::save_options(&json);
            self.dirty_options = false;
        }
        let desired = self.desired_title();
        if desired != self.last_title {
            platform::set_document_title(&desired);
            self.last_title = desired;
        }
        crate::set_page_debug(format!(
            "project={} modal={} progress={} result={}",
            self.project.is_some(),
            self.modal_error.is_some(),
            self.progress.visible,
            self.result.is_some()
        ));
    }

    fn page_body(&mut self, ui: &mut Ui, colors: &Colors) {
        let total_width = ui.available_width();
        ui.horizontal(|ui| {
            ui.spacing_mut().item_spacing = Vec2::ZERO;
            ui.add_space(8.0);
            ui.vertical(|ui| {
                let width = (total_width - 16.0).max(0.0);
                ui.set_width(width);
                ui.set_min_width(width);
                ui.spacing_mut().item_spacing = Vec2::ZERO;
                self.page_cards(ui, width, colors);
            });
        });
    }

    fn page_cards(&mut self, ui: &mut Ui, width: f32, colors: &Colors) {
        ui.add_space(16.0);
        // Intro card (`P4.svelte:126-165`, accent ACCENT_COLOR).
        self.intro_card(ui, colors);
        ui.add_space(16.0);
        // Select Project card (`SelectProject.svelte`, accent #4C97FF).
        self.select_card(ui, colors);
        ui.add_space(16.0);

        if self.project.is_some() {
            self.runtime_card(ui, colors);
            ui.add_space(16.0);
            self.player_card(ui, colors);
            ui.add_space(16.0);
            self.input_card(ui, colors);
            ui.add_space(16.0);
            self.cloud_card(ui, colors);
            ui.add_space(16.0);
            self.advanced_card(ui, colors);
            ui.add_space(16.0);
            self.environment_card(ui, colors);
            ui.add_space(16.0);
            if options::show_app_section(&self.options.target) {
                self.app_card(ui, colors);
                ui.add_space(16.0);
            }
            if self
                .project
                .as_ref()
                .is_some_and(|project| project.uses_steamworks)
            {
                self.steamworks_card(ui, colors);
                ui.add_space(16.0);
            }
            self.actions_card(ui, colors);
            ui.add_space(16.0);
            self.package_card(ui, colors);
            ui.add_space(16.0);
            if self.result.is_some() {
                self.result_card(ui, colors);
            } else if !self.progress.visible {
                self.downloads_placeholder_card(ui, colors);
            }
            if self.result.is_some() || !self.progress.visible {
                ui.add_space(16.0);
            }
            if self.progress.visible {
                self.progress_card(ui, colors);
                ui.add_space(16.0);
            }
        } else if self.progress.visible {
            self.progress_card(ui, colors);
            ui.add_space(16.0);
        } else {
            self.load_to_continue_card(ui, colors);
            ui.add_space(16.0);
        }

        self.footer(ui, width, colors);
        ui.add_space(10.0);
    }

    fn intro_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let locale = self.locale.clone();
        let mut clicked_link = None;
        card(ui, colors, Some(ACCENT_INTRO), None, |ui, width| {
            let mut flow = Flow::new(ui, width);
            widgets::heading(&mut flow, APP_NAME, 1, colors.text, 12.0, 12.0);
            widgets::paragraph(
                &mut flow,
                &i18n::t(&locale, "p4.description1"),
                colors.text,
                12.0,
                false,
            );
            let desc2 = complex_tokens(
                &locale,
                "p4.description2",
                &[(
                    "embedding",
                    i18n::t(&locale, "p4.description2-embedding"),
                    EMBEDDING_DOC.to_owned(),
                )],
            );
            if let Some(url) = controls::rich_paragraph(
                &mut flow,
                12.0,
                12.0,
                &desc2,
                colors.text,
                colors.link,
                "packager.intro.desc2",
                colors,
            ) {
                clicked_link = Some(url);
            }
            let on_scratch = i18n::tr(&locale, "p4.description3-on", &[("{brand}", "Scratch")]);
            let on_github = i18n::tr(&locale, "p4.description3-on", &[("{brand}", "GitHub")]);
            let desc3 = complex_tokens(
                &locale,
                "p4.description3",
                &[
                    ("onScratch", on_scratch, FEEDBACK_SCRATCH.to_owned()),
                    ("onGitHub", on_github, FEEDBACK_GITHUB.to_owned()),
                ],
            );
            if let Some(url) = controls::rich_paragraph(
                &mut flow,
                12.0,
                12.0,
                &desc3,
                colors.text,
                colors.link,
                "packager.intro.desc3",
                colors,
            ) {
                clicked_link = Some(url);
            }
            widgets::paragraph(
                &mut flow,
                &i18n::t(&locale, "p4.disclaimer"),
                colors.text,
                12.0,
                true,
            );
            flow.finish();
        });
        if let Some(url) = clicked_link {
            bridge::open_url(&url);
        }
    }

    fn select_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let mut load_clicked = false;
        card(ui, colors, Some(ACCENT_SELECT), None, |ui, width| {
            let mut flow = Flow::new(ui, width);
            widgets::heading(
                &mut flow,
                &self.tr("select.select"),
                2,
                colors.text,
                12.0,
                12.0,
            );
            widgets::paragraph(
                &mut flow,
                &self.tr("select.selectHelp"),
                colors.text,
                12.0,
                false,
            );

            let labels = [
                self.tr("select.id"),
                self.tr("select.file"),
                self.tr("select.url"),
            ];
            let mut changed_mode: Option<&'static str> = None;

            // Row 1: Scratch project ID or URL.
            {
                let is_id = self.project_mode == "id";
                let label_w =
                    22.0 + text::measure_width(flow.ui.ctx(), &labels[0], colors.normal());
                let input_w = if is_id {
                    (width - label_w - 4.0).clamp(0.0, 300.0 + controls::INPUT_CHROME)
                } else {
                    0.0
                };
                let (row_rect, _) = flow.alloc(12.0, 0.0, 25.0, Sense::hover());
                let radio_rect = Rect::from_min_size(
                    pos2(row_rect.left() + 4.0, row_rect.center().y - 6.5),
                    vec2(13.0, 13.0),
                );
                let radio_resp = flow
                    .ui
                    .interact(
                        radio_rect,
                        flow.ui.make_persistent_id(("select-type", "id")),
                        Sense::click(),
                    )
                    .on_hover_cursor(CursorIcon::PointingHand);
                widgets::draw_radio(
                    flow.ui.painter(),
                    radio_rect,
                    is_id,
                    colors,
                    flow.ui.rect_contains_pointer(row_rect),
                );
                let label_layout = text::layout(
                    flow.ui.ctx(),
                    &labels[0],
                    colors.normal(),
                    Overflow::Visible,
                );
                label_layout.paint(
                    flow.ui.painter(),
                    pos2(
                        row_rect.left() + 22.0,
                        row_rect.center().y - label_layout.size.y / 2.0,
                    ),
                    colors.text,
                );
                let label_hit = Rect::from_min_max(
                    row_rect.min,
                    pos2(row_rect.left() + label_w, row_rect.bottom()),
                );
                let label_resp = flow.ui.interact(
                    label_hit,
                    flow.ui.make_persistent_id(("select-type-label", "id")),
                    Sense::click(),
                );
                if rw_theme::a11y::enabled() {
                    rw_theme::a11y::radio(
                        flow.ui.ctx(),
                        "packager.select.mode.id",
                        &labels[0],
                        "packager.select.mode",
                        label_hit,
                        is_id,
                        false,
                    );
                }
                if radio_resp.clicked() || label_resp.clicked() {
                    changed_mode = Some("id");
                }
                if is_id {
                    let input_rect = Rect::from_min_size(
                        pos2(
                            row_rect.left() + label_w + 4.0,
                            row_rect.center().y - INPUT_HEIGHT / 2.0,
                        ),
                        vec2(input_w, INPUT_HEIGHT),
                    );
                    let field_id = flow.ui.make_persistent_id(("select-id-input",));
                    let before = self.project_id_url.clone();
                    let input_resp = controls::draw_box_input(
                        flow.ui,
                        input_rect,
                        colors,
                        &mut self.project_id_url,
                        "",
                        false,
                        field_id,
                        "packager.select.projectId",
                        &labels[0],
                        BoxKind::Text,
                    );
                    if input_resp.changed() && self.project_id_url != before {
                        let id = extract_project_id(&self.project_id_url);
                        self.project_id_url = format!("https://scratch.mit.edu/projects/{id}");
                        if id != self.project_id {
                            self.project_id = id;
                            self.reset_selection_state();
                        }
                        set_cursor_end(flow.ui.ctx(), field_id, &self.project_id_url);
                    }
                    if input_resp.gained_focus() {
                        select_all_text(flow.ui.ctx(), field_id, &self.project_id_url);
                    }
                    if input_resp.has_focus()
                        && flow.ui.input(|input| input.key_pressed(egui::Key::Enter))
                    {
                        load_clicked = true;
                    }
                }
            }

            // Row 2: File.
            {
                let is_file = self.project_mode == "file";
                let (row_rect, _) = flow.alloc(0.0, 0.0, 25.0, Sense::hover());
                let radio_rect = Rect::from_min_size(
                    pos2(row_rect.left() + 4.0, row_rect.center().y - 6.5),
                    vec2(13.0, 13.0),
                );
                let radio_resp = flow
                    .ui
                    .interact(
                        radio_rect,
                        flow.ui.make_persistent_id(("select-type", "file")),
                        Sense::click(),
                    )
                    .on_hover_cursor(CursorIcon::PointingHand);
                widgets::draw_radio(
                    flow.ui.painter(),
                    radio_rect,
                    is_file,
                    colors,
                    flow.ui.rect_contains_pointer(row_rect),
                );
                let label_layout = text::layout(
                    flow.ui.ctx(),
                    &labels[1],
                    colors.normal(),
                    Overflow::Visible,
                );
                let label_right = row_rect.left() + 22.0 + label_layout.size.x;
                label_layout.paint(
                    flow.ui.painter(),
                    pos2(
                        row_rect.left() + 22.0,
                        row_rect.center().y - label_layout.size.y / 2.0,
                    ),
                    colors.text,
                );
                let label_hit =
                    Rect::from_min_max(row_rect.min, pos2(label_right, row_rect.bottom()));
                let label_resp = flow.ui.interact(
                    label_hit,
                    flow.ui.make_persistent_id(("select-type-label", "file")),
                    Sense::click(),
                );
                if rw_theme::a11y::enabled() {
                    rw_theme::a11y::radio(
                        flow.ui.ctx(),
                        "packager.select.mode.file",
                        &labels[1],
                        "packager.select.mode",
                        label_hit,
                        is_file,
                        false,
                    );
                }
                if radio_resp.clicked() || label_resp.clicked() {
                    changed_mode = Some("file");
                }
                if is_file {
                    let file_width =
                        (width - (label_right - row_rect.left()) - 4.0).clamp(80.0, 260.0);
                    let file_rect = Rect::from_min_size(
                        pos2(label_right + 4.0, row_rect.center().y - 10.5),
                        vec2(file_width, 21.0),
                    );
                    if native_file_input(
                        flow.ui,
                        file_rect,
                        colors,
                        self.project.as_ref().map(|project| project.title.as_str()),
                        "packager.select.fileInput",
                    ) {
                        bridge::pick_project();
                    }
                }
            }

            // Row 3: Other URL.
            {
                let is_url = self.project_mode == "url";
                let label_w =
                    22.0 + text::measure_width(flow.ui.ctx(), &labels[2], colors.normal());
                let input_w = if is_url {
                    (width - label_w - 4.0).clamp(0.0, 300.0 + controls::INPUT_CHROME)
                } else {
                    0.0
                };
                let (row_rect, _) = flow.alloc(0.0, 12.0, 25.0, Sense::hover());
                let radio_rect = Rect::from_min_size(
                    pos2(row_rect.left() + 4.0, row_rect.center().y - 6.5),
                    vec2(13.0, 13.0),
                );
                let radio_resp = flow
                    .ui
                    .interact(
                        radio_rect,
                        flow.ui.make_persistent_id(("select-type", "url")),
                        Sense::click(),
                    )
                    .on_hover_cursor(CursorIcon::PointingHand);
                widgets::draw_radio(
                    flow.ui.painter(),
                    radio_rect,
                    is_url,
                    colors,
                    flow.ui.rect_contains_pointer(row_rect),
                );
                let label_layout = text::layout(
                    flow.ui.ctx(),
                    &labels[2],
                    colors.normal(),
                    Overflow::Visible,
                );
                label_layout.paint(
                    flow.ui.painter(),
                    pos2(
                        row_rect.left() + 22.0,
                        row_rect.center().y - label_layout.size.y / 2.0,
                    ),
                    colors.text,
                );
                let label_hit = Rect::from_min_max(
                    row_rect.min,
                    pos2(row_rect.left() + label_w, row_rect.bottom()),
                );
                let label_resp = flow.ui.interact(
                    label_hit,
                    flow.ui.make_persistent_id(("select-type-label", "url")),
                    Sense::click(),
                );
                if rw_theme::a11y::enabled() {
                    rw_theme::a11y::radio(
                        flow.ui.ctx(),
                        "packager.select.mode.url",
                        &labels[2],
                        "packager.select.mode",
                        label_hit,
                        is_url,
                        false,
                    );
                }
                if radio_resp.clicked() || label_resp.clicked() {
                    changed_mode = Some("url");
                }
                if is_url {
                    let input_rect = Rect::from_min_size(
                        pos2(
                            row_rect.left() + label_w + 4.0,
                            row_rect.center().y - INPUT_HEIGHT / 2.0,
                        ),
                        vec2(input_w, INPUT_HEIGHT),
                    );
                    let field_id = flow.ui.make_persistent_id(("select-url-input",));
                    let input_resp = controls::draw_box_input(
                        flow.ui,
                        input_rect,
                        colors,
                        &mut self.project_url,
                        "https://...",
                        false,
                        field_id,
                        "packager.select.projectUrl",
                        &labels[2],
                        BoxKind::Text,
                    );
                    if input_resp.has_focus()
                        && flow.ui.input(|input| input.key_pressed(egui::Key::Enter))
                    {
                        load_clicked = true;
                    }
                }
            }
            if let Some(mode) = changed_mode
                && mode != self.project_mode
            {
                self.project_mode = mode.to_owned();
                self.reset_selection_state();
            }

            if self.project_mode == "id" {
                widgets::paragraph(
                    &mut flow,
                    &self.tr("select.unsharedProjects"),
                    colors.text,
                    MARGIN_COLLAPSE,
                    false,
                );
                widgets::paragraph(
                    &mut flow,
                    &self.tr("select.unsharedProjectsWorkaround"),
                    colors.text,
                    MARGIN_COLLAPSE,
                    false,
                );
                let more = complex_tokens(
                    &self.locale,
                    "select.unsharedProjectsMore",
                    &[(
                        "link",
                        "https://docs.turbowarp.org/unshared-projects".to_owned(),
                        "https://docs.turbowarp.org/unshared-projects".to_owned(),
                    )],
                );
                if let Some(url) = controls::rich_paragraph(
                    &mut flow,
                    MARGIN_COLLAPSE,
                    MARGIN_COLLAPSE,
                    &more,
                    colors.text,
                    colors.link,
                    "packager.select.more",
                    colors,
                ) {
                    bridge::open_url(&url);
                }
            }
            let load_label = self.tr("select.loadProject");
            let button_size = widgets::button_size(flow.ui, &load_label);
            let (button_row, _) = flow.alloc(0.0, 0.0, button_size.y, Sense::hover());
            let button_rect = Rect::from_min_size(button_row.min, button_size);
            let load_id = flow.ui.make_persistent_id("packager-select-load");
            let click = widgets::button(
                flow.ui,
                button_rect,
                load_id,
                &load_label,
                ACCENT_INTRO,
                colors,
            );
            if rw_theme::a11y::enabled() {
                rw_theme::a11y::button(
                    flow.ui.ctx(),
                    "packager.select.load",
                    &load_label,
                    button_rect,
                );
            }
            if click.clicked() {
                load_clicked = true;
            }
            flow.finish();
        });
        if load_clicked {
            self.begin_load();
        }
    }

    fn begin_load(&mut self) {
        match self.project_mode.as_str() {
            "id" => {
                let id = extract_project_id(&self.project_id_url);
                if id.is_empty() {
                    self.modal_error = Some(self.tr("select.invalidId"));
                    return;
                }
                self.project_id = id.clone();
                self.clear_for_project_load();
                bridge::cancel();
                bridge::load("id", &id);
            }
            "url" => {
                let url = self.project_url.trim().to_owned();
                if !is_valid_url(&url) {
                    self.modal_error = Some(self.tr("select.invalidUrl"));
                    return;
                }
                self.clear_for_project_load();
                bridge::cancel();
                bridge::load("url", &url);
            }
            "file" => {
                bridge::pick_project();
            }
            _ => {}
        }
    }

    fn load_to_continue_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let label = self.tr("select.loadToContinue");
        center_card(ui, colors, None, |ui, rect| {
            let layout =
                widgets::wrap_layout(ui, &label, TextStyle::gui(16.0).italic(), rect.width());
            widgets::paint_center(ui.painter(), rect, &layout, colors.text);
        });
    }

    fn progress_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let info = self.progress.clone();
        center_card(ui, colors, None, |ui, rect| {
            let text_color = colors.text;
            let bar_w = 202.0;
            let bar_h = 12.0;
            let bar_rect = Rect::from_min_size(
                pos2(rect.center().x - bar_w / 2.0, rect.center().y - 17.0),
                vec2(bar_w, bar_h),
            );
            let painter = ui.painter();
            // Progress.svelte:13-22 (`width:200px;height:10px;border:1px solid currentColor;
            // margin-bottom:4px;background:black`, dark transparent; inner white).
            painter.rect_filled(
                bar_rect,
                0.0,
                if colors.dark {
                    Color32::TRANSPARENT
                } else {
                    Color32::BLACK
                },
            );
            let inner_w = 200.0 * info.value.clamp(0.0, 1.0);
            if inner_w > 0.0 {
                painter.rect_filled(
                    Rect::from_min_size(bar_rect.min + vec2(1.0, 1.0), vec2(inner_w, 10.0)),
                    0.0,
                    Color32::WHITE,
                );
            }
            painter.rect_stroke(
                bar_rect,
                0.0,
                Stroke::new(1.0, text_color),
                StrokeKind::Inside,
            );
            let style = TextStyle::gui(16.0).italic();
            let text_layout =
                text::layout(ui.ctx(), &info.text, style, Overflow::Wrap(rect.width()));
            let text_pos = pos2(
                rect.center().x - text_layout.size.x / 2.0,
                bar_rect.bottom() + 4.0,
            );
            text_layout.paint(painter, text_pos, text_color);
            if rw_theme::a11y::enabled() {
                rw_theme::a11y::alert(
                    ui.ctx(),
                    "packager.progress",
                    &info.text,
                    Rect::from_min_size(text_pos, text_layout.size),
                );
            }
        });
    }

    // ---------------------------------------------------- runtime options card

    fn runtime_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let reset_label = self.tr("reset.reset");
        let clicked_reset = card(
            ui,
            colors,
            Some(ACCENT_RUNTIME),
            Some(("runtime", reset_label.as_str())),
            |ui, width| {
                self.runtime_body(ui, width, colors);
            },
        );
        if clicked_reset && bridge::confirm(&self.tr("reset.confirm")) {
            self.options.reset_paths(
                &self.defaults,
                &[
                    "turbo",
                    "framerate",
                    "interpolation",
                    "highQualityPen",
                    "maxClones",
                    "fencing",
                    "miscLimits",
                    "stageWidth",
                    "stageHeight",
                    "resizeMode",
                    "username",
                ],
            );
            self.drafts.clear();
            self.mark_options_changed();
        }
    }

    fn runtime_body(&mut self, ui: &mut Ui, width: f32, colors: &Colors) {
        let mut flow = Flow::new(ui, width);
        widgets::heading(
            &mut flow,
            &self.tr("options.runtimeOptions"),
            2,
            colors.text,
            12.0,
            12.0,
        );
        if self.project.as_ref().is_some_and(|p| p.stored_config) {
            widgets::paragraph(
                &mut flow,
                &self.tr("options.storedWarning"),
                colors.text,
                MARGIN_COLLAPSE,
                false,
            );
        }
        let mut changed = false;
        let label = self.tr("options.turbo");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.turbo",
            &label,
            &label,
            self.options.turbo,
            None,
            None,
            colors,
        ) {
            self.options.turbo = !self.options.turbo;
            changed = true;
        }

        // Framerate row: label + number input + LearnMore.
        let label = self.tr("options.framerate");
        let help_label = self.tr("options.learnMore");
        let key = "framerate";
        let draft = self.numeric_draft(key, self.options.framerate.get());
        let invalid = parse_number(&draft, Some(0.0), Some(240.0)).is_none();
        let help_url = learn_more("custom-fps");
        self.number_scratch = draft;
        if controls::text_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            &label,
            &mut self.number_scratch,
            50.0,
            "",
            invalid,
            "packager.opt.framerate",
            BoxKind::Number,
            Some((help_url.as_str(), help_label.as_str())),
            colors,
        ) && let Some(number) = parse_number(&self.number_scratch, Some(0.0), Some(240.0))
        {
            self.options.framerate = JsNumber(number);
            changed = true;
        }
        let draft_value = self.number_scratch.clone();
        self.finish_numeric_draft(key, draft_value);

        let label = self.tr("options.interpolation");
        let help_url = learn_more("interpolation");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.interpolation",
            &label,
            &label,
            self.options.interpolation,
            None,
            Some((help_url.as_str(), help_label.as_str())),
            colors,
        ) {
            self.options.interpolation = !self.options.interpolation;
            changed = true;
        }

        let label = self.tr("options.highQualityPen");
        let help_url = learn_more("high-quality-pen");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.highQualityPen",
            &label,
            &label,
            self.options.high_quality_pen,
            None,
            Some((help_url.as_str(), help_label.as_str())),
            colors,
        ) {
            self.options.high_quality_pen = !self.options.high_quality_pen;
            changed = true;
        }

        let label = self.tr("options.infiniteClones");
        let help_url = learn_more("infinite-clones");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.infiniteClones",
            &label,
            &label,
            self.options.max_clones.is_infinite(),
            None,
            Some((help_url.as_str(), help_label.as_str())),
            colors,
        ) {
            self.options.max_clones = if self.options.max_clones.is_infinite() {
                JsNumber(300.0)
            } else {
                JsNumber::INFINITY
            };
            changed = true;
        }

        let label = self.tr("options.removeFencing");
        let help_url = learn_more("remove-fencing");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.removeFencing",
            &label,
            &label,
            !self.options.fencing,
            None,
            Some((help_url.as_str(), help_label.as_str())),
            colors,
        ) {
            self.options.fencing = !self.options.fencing;
            changed = true;
        }

        let label = self.tr("options.removeMiscLimits");
        let help_url = learn_more("remove-misc-limits");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.removeMiscLimits",
            &label,
            &label,
            !self.options.misc_limits,
            None,
            Some((help_url.as_str(), help_label.as_str())),
            colors,
        ) {
            self.options.misc_limits = !self.options.misc_limits;
            changed = true;
        }

        let label = self.tr("options.username");
        if controls::text_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            &label,
            &mut self.options.username,
            150.0,
            "",
            false,
            "packager.opt.username",
            BoxKind::Text,
            None,
            colors,
        ) {
            changed = true;
        }

        let has_cloud = self
            .project
            .as_ref()
            .is_some_and(|project| !project.cloud_variables.is_empty());
        if options::show_custom_username_warning(
            &self.options.username,
            &self.defaults.username,
            if has_cloud { 1 } else { 0 },
        ) {
            controls::warning_box(
                &mut flow,
                &self.tr("options.customUsernameWarning"),
                OPTIONS_P_MARGIN,
                OPTIONS_P_MARGIN,
            );
        }

        let label = self.tr("options.closeWhenStopped");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.closeWhenStopped",
            &label,
            &label,
            self.options.close_when_stopped,
            None,
            None,
            colors,
        ) {
            self.options.close_when_stopped = !self.options.close_when_stopped;
            changed = true;
        }

        widgets::heading(
            &mut flow,
            &self.tr("options.stage"),
            3,
            colors.text,
            12.0,
            12.0,
        );
        self.stage_size_row(&mut flow, colors, &mut changed, &help_label);

        // `div.group` with margin 12px 0 around the resize-mode radios
        // (`PackagerOptions.svelte:428-442`): the first row's margin collapses with the group
        // top and the last row's with the group bottom.
        let modes: [(&str, String, Option<&str>); 3] = [
            ("preserve-ratio", self.tr("options.preserveRatio"), None),
            ("stretch", self.tr("options.stretch"), None),
            (
                "dynamic-resize",
                self.tr("options.dynamicResize"),
                Some("packager/dynamic-stage-resize"),
            ),
        ];
        let count = modes.len();
        for (index, (value, label, slug)) in modes.into_iter().enumerate() {
            let margin_top = if index == 0 {
                GROUP_MARGIN
            } else {
                OPTION_MARGIN
            };
            let margin_bottom = if index + 1 == count {
                GROUP_MARGIN
            } else {
                OPTION_MARGIN
            };
            let help = slug.map(|slug| (learn_more(slug), help_label.clone()));
            let help_ref = help
                .as_ref()
                .map(|(url, name)| (url.as_str(), name.as_str()));
            if controls::choice_row(
                &mut flow,
                margin_top,
                margin_bottom,
                &format!("packager.opt.resize.{value}"),
                &label,
                &label,
                self.options.resize_mode == value,
                Some("packager.resizeMode"),
                help_ref,
                colors,
            ) {
                self.options.resize_mode = value.to_owned();
                changed = true;
            }
        }
        flow.skip_bottom_margin();
        flow.finish();
        if changed {
            self.mark_options_changed();
        }
    }

    fn stage_size_row(
        &mut self,
        flow: &mut Flow<'_>,
        colors: &Colors,
        changed: &mut bool,
        help_label: &str,
    ) {
        // Label + "width × height" + LearnMore in one inline row.
        let label = self.tr("options.stageSize");
        let style = colors.normal();
        let width_total = flow.width;
        let line_h = text::measure(flow.ui.ctx(), "Mg", style).y;
        let space_w = text::measure_width(flow.ui.ctx(), " ", style);
        let help_w = text::measure_width(flow.ui.ctx(), "(?)", style);
        let label_layout = text::layout(flow.ui.ctx(), &label, style, Overflow::Wrap(width_total));
        let row_h = line_h.max(INPUT_HEIGHT);
        let (rect, _) = flow.alloc(OPTION_MARGIN, OPTION_MARGIN, row_h, Sense::hover());
        label_layout.paint(
            flow.ui.painter(),
            pos2(
                rect.left(),
                rect.top() + (row_h - label_layout.size.y) / 2.0,
            ),
            colors.text,
        );
        let input_y = rect.top() + (row_h - INPUT_HEIGHT) / 2.0;
        let mut x = label_layout.size.x.min(width_total) + space_w;
        let mut width_draft = self.numeric_draft("stageWidth", self.options.stage_width.get());
        let width_invalid = parse_number(&width_draft, Some(1.0), Some(4096.0)).is_none();
        let w_rect = Rect::from_min_size(
            pos2(rect.left() + x, input_y),
            vec2(NUMBER_WIDTH, INPUT_HEIGHT),
        );
        let width_id = flow.ui.make_persistent_id(("packager.input", "stageWidth"));
        let w_resp = controls::draw_box_input(
            flow.ui,
            w_rect,
            colors,
            &mut width_draft,
            "",
            width_invalid,
            width_id,
            "packager.opt.stageWidth",
            &label,
            BoxKind::Number,
        );
        if w_resp.changed()
            && let Some(number) = parse_number(&width_draft, Some(1.0), Some(4096.0))
        {
            self.options.stage_width = JsNumber(number);
            *changed = true;
        }
        self.finish_numeric_draft("stageWidth", width_draft);
        x += NUMBER_WIDTH;
        let times_layout = text::layout(flow.ui.ctx(), "×", style, Overflow::Visible);
        times_layout.paint(
            flow.ui.painter(),
            pos2(
                rect.left() + x + space_w,
                rect.top() + (row_h - times_layout.size.y) / 2.0,
            ),
            colors.text,
        );
        x += space_w + times_layout.size.x;
        let mut height_draft = self.numeric_draft("stageHeight", self.options.stage_height.get());
        let height_invalid = parse_number(&height_draft, Some(1.0), Some(4096.0)).is_none();
        let h_rect = Rect::from_min_size(
            pos2(rect.left() + x + space_w, input_y),
            vec2(NUMBER_WIDTH, INPUT_HEIGHT),
        );
        let height_id = flow
            .ui
            .make_persistent_id(("packager.input", "stageHeight"));
        let h_resp = controls::draw_box_input(
            flow.ui,
            h_rect,
            colors,
            &mut height_draft,
            "",
            height_invalid,
            height_id,
            "packager.opt.stageHeight",
            &label,
            BoxKind::Number,
        );
        if h_resp.changed()
            && let Some(number) = parse_number(&height_draft, Some(1.0), Some(4096.0))
        {
            self.options.stage_height = JsNumber(number);
            *changed = true;
        }
        self.finish_numeric_draft("stageHeight", height_draft);
        x += space_w + NUMBER_WIDTH;
        let help_x = x + space_w;
        if help_x + help_w <= width_total {
            let help_rect = Rect::from_min_size(
                pos2(rect.left() + help_x, rect.top() + (row_h - line_h) / 2.0),
                vec2(help_w, line_h),
            );
            let help_href = learn_more("custom-stage-size");
            let resp = flow
                .ui
                .interact(
                    help_rect,
                    flow.ui.make_persistent_id(("help", "stageSize")),
                    Sense::click(),
                )
                .on_hover_cursor(CursorIcon::PointingHand);
            let color = if resp.is_pointer_button_down_on() {
                colors.active_link
            } else {
                colors.link
            };
            text::paint(flow.ui.painter(), help_rect.min, "(?)", style, color);
            if resp.hovered() {
                flow.ui.painter().line_segment(
                    [
                        pos2(help_rect.left(), help_rect.bottom() - 1.5),
                        pos2(help_rect.right(), help_rect.bottom() - 1.5),
                    ],
                    Stroke::new(1.0, color),
                );
            }
            if rw_theme::a11y::enabled() {
                rw_theme::a11y::link(
                    flow.ui.ctx(),
                    "packager.opt.stageSize.help",
                    help_label,
                    &help_href,
                    help_rect,
                );
            }
            if resp.clicked() {
                bridge::open_url(&help_href);
            }
        }
    }

    // ----------------------------------------------------- player options card

    fn player_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let reset_label = self.tr("reset.reset");
        let clicked_reset = card(
            ui,
            colors,
            Some(ACCENT_PLAYER),
            Some(("player", reset_label.as_str())),
            |ui, width| self.player_body(ui, width, colors),
        );
        if clicked_reset && bridge::confirm(&self.tr("reset.confirm")) {
            self.images.icon = ImageSlot::default();
            self.images.loading = ImageSlot::default();
            self.options.reset_paths(
                &self.defaults,
                &[
                    "app.windowTitle",
                    "loadingScreen",
                    "autoplay",
                    "controls",
                    "appearance",
                    "monitors",
                ],
            );
            self.drafts.clear();
            self.mark_options_changed();
        }
    }

    fn player_body(&mut self, ui: &mut Ui, width: f32, colors: &Colors) {
        let mut flow = Flow::new(ui, width);
        widgets::heading(
            &mut flow,
            &self.tr("options.playerOptions"),
            2,
            colors.text,
            12.0,
            12.0,
        );
        let mut changed = false;

        let label = self.tr("options.pageTitle");
        if controls::text_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            &label,
            &mut self.options.app.window_title,
            200.0,
            "",
            false,
            "packager.opt.windowTitle",
            BoxKind::Text,
            None,
            colors,
        ) {
            changed = true;
        }
        let label = self.tr("options.icon");
        self.image_input_row(
            &mut flow,
            "icon",
            &[(Some((64.0, 64.0))), Some((32.0, 32.0)), Some((16.0, 16.0))],
            &label,
            OPTION_MARGIN,
            OPTION_MARGIN,
            colors,
        );

        widgets::heading(
            &mut flow,
            &self.tr("options.loadingScreen"),
            3,
            colors.text,
            12.0,
            12.0,
        );
        let label = self.tr("options.showProgressBar");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.progressBar",
            &label,
            &label,
            self.options.loading_screen.progress_bar,
            None,
            None,
            colors,
        ) {
            self.options.loading_screen.progress_bar = !self.options.loading_screen.progress_bar;
            changed = true;
        }
        let label = self.tr("options.loadingScreenText");
        let placeholder = self.tr("options.loadingScreenTextPlaceholder");
        if controls::text_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            &label,
            &mut self.options.loading_screen.text,
            200.0,
            &placeholder,
            false,
            "packager.opt.loadingScreenText",
            BoxKind::Text,
            None,
            colors,
        ) {
            changed = true;
        }
        let label = self.tr("options.loadingScreenImage");
        self.image_input_row(
            &mut flow,
            "loading",
            &[None],
            &label,
            OPTION_MARGIN,
            OPTION_MARGIN,
            colors,
        );
        if options::show_loading_image_mode(self.images.loading.is_set()) {
            let label = self.tr("options.sizeNormal");
            if controls::choice_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                "packager.opt.imageMode.normal",
                &label,
                &label,
                self.options.loading_screen.image_mode == "normal",
                Some("packager.loadingImageMode"),
                None,
                colors,
            ) {
                self.options.loading_screen.image_mode = "normal".into();
                changed = true;
            }
            let label = self.tr("options.sizeStretch");
            if controls::choice_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                "packager.opt.imageMode.stretch",
                &label,
                &label,
                self.options.loading_screen.image_mode == "stretch",
                Some("packager.loadingImageMode"),
                None,
                colors,
            ) {
                self.options.loading_screen.image_mode = "stretch".into();
                changed = true;
            }
        }

        widgets::heading(
            &mut flow,
            &self.tr("options.controls"),
            3,
            colors.text,
            12.0,
            12.0,
        );
        // `div.group` around the autoplay checkbox and its hint when enabled
        // (`PackagerOptions.svelte:499-506`); the group margin is 12px 0.
        let autoplay_on = self.options.autoplay;
        let label = self.tr("options.autoplay");
        if controls::choice_row(
            &mut flow,
            GROUP_MARGIN,
            if autoplay_on {
                OPTION_MARGIN
            } else {
                GROUP_MARGIN
            },
            "packager.opt.autoplay",
            &label,
            &label,
            self.options.autoplay,
            None,
            None,
            colors,
        ) {
            self.options.autoplay = !self.options.autoplay;
            changed = true;
        }
        if options::show_autoplay_hint(autoplay_on) {
            let hint = self.tr("options.autoplayHint");
            let layout = widgets::wrap_layout(flow.ui, &hint, colors.normal(), flow.width);
            let (hint_rect, _) = flow.alloc(0.0, GROUP_MARGIN, layout.size.y, Sense::hover());
            layout.paint(flow.ui.painter(), hint_rect.min, colors.text);
        }
        let label = self.tr("options.showFlag");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.showFlag",
            &label,
            &label,
            self.options.controls.green_flag.enabled,
            None,
            None,
            colors,
        ) {
            self.options.controls.green_flag.enabled = !self.options.controls.green_flag.enabled;
            changed = true;
        }
        let label = self.tr("options.showStop");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.showStop",
            &label,
            &label,
            self.options.controls.stop_all.enabled,
            None,
            None,
            colors,
        ) {
            self.options.controls.stop_all.enabled = !self.options.controls.stop_all.enabled;
            changed = true;
        }
        let label = self.tr("options.showPause");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.showPause",
            &label,
            &label,
            self.options.controls.pause.enabled,
            None,
            None,
            colors,
        ) {
            self.options.controls.pause.enabled = !self.options.controls.pause.enabled;
            changed = true;
        }
        let label = self.tr("options.showFullscreen");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.showFullscreen",
            &label,
            &label,
            self.options.controls.fullscreen.enabled,
            None,
            None,
            colors,
        ) {
            self.options.controls.fullscreen.enabled = !self.options.controls.fullscreen.enabled;
            changed = true;
        }
        widgets::paragraph(
            &mut flow,
            &self.tr("options.controlsHelp"),
            colors.text,
            OPTIONS_P_MARGIN,
            false,
        );

        widgets::heading(
            &mut flow,
            &self.tr("options.colors"),
            3,
            colors.text,
            12.0,
            12.0,
        );
        let label = self.tr("options.backgroundColor");
        let hex = self.options.appearance.background.clone();
        self.color_option_row(
            &mut flow,
            &label,
            &hex,
            "packager.color.background",
            ColorTarget::Background,
            colors,
        );
        let label = self.tr("options.foregroundColor");
        let hex = self.options.appearance.foreground.clone();
        self.color_option_row(
            &mut flow,
            &label,
            &hex,
            "packager.color.foreground",
            ColorTarget::Foreground,
            colors,
        );
        let label = self.tr("options.accentColor");
        let hex = self.options.appearance.accent.clone();
        self.color_option_row(
            &mut flow,
            &label,
            &hex,
            "packager.color.accent",
            ColorTarget::Accent,
            colors,
        );

        widgets::heading(
            &mut flow,
            &self.tr("options.monitors"),
            3,
            colors.text,
            12.0,
            12.0,
        );
        let label = self.tr("options.editableLists");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.editableLists",
            &label,
            &label,
            self.options.monitors.editable_lists,
            None,
            None,
            colors,
        ) {
            self.options.monitors.editable_lists = !self.options.monitors.editable_lists;
            changed = true;
        }
        let label = self.tr("options.variableColor");
        let hex = self.options.monitors.variable_color.clone();
        self.color_option_row(
            &mut flow,
            &label,
            &hex,
            "packager.color.variable",
            ColorTarget::VariableColor,
            colors,
        );
        let label = self.tr("options.listColor");
        let hex = self.options.monitors.list_color.clone();
        self.color_option_row(
            &mut flow,
            &label,
            &hex,
            "packager.color.list",
            ColorTarget::ListColor,
            colors,
        );

        flow.skip_bottom_margin();
        flow.finish();
        if changed {
            self.mark_options_changed();
        }
    }

    fn color_option_row(
        &mut self,
        flow: &mut Flow<'_>,
        label: &str,
        hex: &str,
        id: &str,
        target: ColorTarget,
        colors: &Colors,
    ) {
        let (swatch, clicked) =
            controls::color_row(flow, OPTION_MARGIN, OPTION_MARGIN, label, hex, id, colors);
        if clicked {
            if self.open_color.as_ref().is_some_and(|popup| popup.id == id) {
                self.open_color = None;
            } else {
                let rgb = controls::parse_hex_color(hex).unwrap_or([0, 0, 0]);
                let (h, s, v) = rgb_to_hsv(rgb);
                self.open_color = Some(ColorPopup {
                    id: id.to_owned(),
                    target,
                    anchor: swatch,
                    h,
                    s,
                    v,
                    hex_draft: controls::hex_color(rgb),
                });
                self.open_select = None;
                self.select_info = None;
            }
        }
        if let Some(popup) = &mut self.open_color
            && popup.id == id
        {
            popup.anchor = swatch;
        }
    }

    // ------------------------------------------------------ input options card

    fn input_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let reset_label = self.tr("reset.reset");
        let clicked_reset = card(
            ui,
            colors,
            Some(ACCENT_INPUT),
            Some(("input", reset_label.as_str())),
            |ui, width| self.input_body(ui, width, colors),
        );
        if clicked_reset && bridge::confirm(&self.tr("reset.confirm")) {
            self.images.cursor = ImageSlot::default();
            self.options
                .reset_paths(&self.defaults, &["cursor", "chunks"]);
            self.drafts.clear();
            self.mark_options_changed();
        }
    }

    fn input_body(&mut self, ui: &mut Ui, width: f32, colors: &Colors) {
        let mut flow = Flow::new(ui, width);
        widgets::heading(
            &mut flow,
            &self.tr("options.interaction"),
            2,
            colors.text,
            12.0,
            12.0,
        );
        let mut changed = false;
        let cursor_modes = [
            ("auto", self.tr("options.normalCursor")),
            ("none", self.tr("options.noCursor")),
            ("custom", self.tr("options.customCursor")),
        ];
        let mode_count = cursor_modes.len();
        for (index, (value, label)) in cursor_modes.into_iter().enumerate() {
            if controls::choice_row(
                &mut flow,
                if index == 0 {
                    GROUP_MARGIN
                } else {
                    OPTION_MARGIN
                },
                if index + 1 == mode_count {
                    GROUP_MARGIN
                } else {
                    OPTION_MARGIN
                },
                &format!("packager.opt.cursor.{value}"),
                &label,
                &label,
                self.options.cursor.cursor_type == value,
                Some("packager.cursorType"),
                None,
                colors,
            ) {
                self.options.cursor.cursor_type = value.to_owned();
                changed = true;
            }
        }
        if options::show_custom_cursor_options(&self.options.cursor.cursor_type) {
            self.image_input_row(
                &mut flow,
                "cursor",
                &[Some((32.0, 32.0)), Some((16.0, 16.0))],
                "",
                OPTION_MARGIN,
                OPTION_MARGIN,
                colors,
            );
            widgets::paragraph(
                &mut flow,
                &self.tr("options.cursorHelp"),
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
            // Cursor center row: "Cursor center: X: [50] Y: [50] [Automatically center]".
            let label = self.tr("options.cursorCenter");
            let style = colors.normal();
            let line_h = text::measure(flow.ui.ctx(), "Mg", style).y;
            let row_h = line_h.max(32.0);
            let (rect, _) = flow.alloc(OPTION_MARGIN, OPTION_MARGIN, row_h, Sense::hover());
            let mut x = rect.left();
            let cy = rect.center().y;
            let label_layout = text::layout(flow.ui.ctx(), &label, style, Overflow::Visible);
            label_layout.paint(
                flow.ui.painter(),
                pos2(x, cy - label_layout.size.y / 2.0),
                colors.text,
            );
            x += label_layout.size.x + 4.0;
            let x_label = text::layout(flow.ui.ctx(), "X:", style, Overflow::Visible);
            x_label.paint(
                flow.ui.painter(),
                pos2(x, cy - x_label.size.y / 2.0),
                colors.text,
            );
            x += x_label.size.x + 4.0;
            let mut x_draft = self.numeric_draft("cursorX", self.options.cursor.center.x.get());
            let x_invalid = parse_number(&x_draft, Some(0.0), None).is_none();
            let x_rect = Rect::from_min_size(
                pos2(x, cy - INPUT_HEIGHT / 2.0),
                vec2(NUMBER_WIDTH, INPUT_HEIGHT),
            );
            let x_id = flow.ui.make_persistent_id(("packager.input", "cursorX"));
            let x_resp = controls::draw_box_input(
                flow.ui,
                x_rect,
                colors,
                &mut x_draft,
                "",
                x_invalid,
                x_id,
                "packager.opt.cursorX",
                "X:",
                BoxKind::Number,
            );
            if x_resp.changed()
                && let Some(number) = parse_number(&x_draft, Some(0.0), None)
            {
                self.options.cursor.center.x = JsNumber(number);
                changed = true;
            }
            self.finish_numeric_draft("cursorX", x_draft);
            x += 50.0 + 8.0;
            let y_label = text::layout(flow.ui.ctx(), "Y:", style, Overflow::Visible);
            y_label.paint(
                flow.ui.painter(),
                pos2(x, cy - y_label.size.y / 2.0),
                colors.text,
            );
            x += y_label.size.x + 4.0;
            let mut y_draft = self.numeric_draft("cursorY", self.options.cursor.center.y.get());
            let y_invalid = parse_number(&y_draft, Some(0.0), None).is_none();
            let y_rect = Rect::from_min_size(
                pos2(x, cy - INPUT_HEIGHT / 2.0),
                vec2(NUMBER_WIDTH, INPUT_HEIGHT),
            );
            let y_id = flow.ui.make_persistent_id(("packager.input", "cursorY"));
            let y_resp = controls::draw_box_input(
                flow.ui,
                y_rect,
                colors,
                &mut y_draft,
                "",
                y_invalid,
                y_id,
                "packager.opt.cursorY",
                "Y:",
                BoxKind::Number,
            );
            if y_resp.changed()
                && let Some(number) = parse_number(&y_draft, Some(0.0), None)
            {
                self.options.cursor.center.y = JsNumber(number);
                changed = true;
            }
            self.finish_numeric_draft("cursorY", y_draft);
            x += 50.0 + 4.0;
            let auto_label = self.tr("options.automaticallyCenter");
            let auto_size = native_button_size(flow.ui, &auto_label, colors);
            let auto_rect = Rect::from_min_size(pos2(x, cy - auto_size.y / 2.0), auto_size);
            let disabled = !self.images.cursor.is_set();
            let auto_id = flow.ui.make_persistent_id("cursor-auto-center");
            if native_button(flow.ui, auto_rect, auto_id, &auto_label, colors, disabled) {
                let size = self.images.cursor.size();
                self.options.cursor.center.x = JsNumber(f64::from((size.x / 2.0).round()));
                self.options.cursor.center.y = JsNumber(f64::from((size.y / 2.0).round()));
                changed = true;
            }
            if rw_theme::a11y::enabled() {
                rw_theme::a11y::button_with_disabled(
                    flow.ui.ctx(),
                    "packager.opt.cursorAutoCenter",
                    &auto_label,
                    auto_rect,
                    disabled,
                );
            }
        }

        // Pointer lock `div.group`: checkbox label (block) followed by its anchor.
        let label = self.tr("options.pointerlock");
        let help = self.tr("options.pointerlockHelp");
        let help_url = "https://experiments.turbowarp.org/pointerlock/".to_owned();
        if controls::choice_row(
            &mut flow,
            GROUP_MARGIN,
            OPTION_MARGIN,
            "packager.opt.pointerlock",
            &label,
            &label,
            self.options.chunks.pointerlock,
            None,
            None,
            colors,
        ) {
            self.options.chunks.pointerlock = !self.options.chunks.pointerlock;
            changed = true;
        }
        self.plain_link_row(
            &mut flow,
            &help,
            &help_url,
            "packager.opt.pointerlock.help",
            OPTION_MARGIN,
            GROUP_MARGIN,
            colors,
        );

        let label = self.tr("options.gamepad");
        let help = self.tr("options.gamepadHelp");
        let help_url = "https://turbowarp.org/addons#gamepad".to_owned();
        if controls::choice_row(
            &mut flow,
            GROUP_MARGIN,
            OPTION_MARGIN,
            "packager.opt.gamepad",
            &label,
            &label,
            self.options.chunks.gamepad,
            None,
            None,
            colors,
        ) {
            self.options.chunks.gamepad = !self.options.chunks.gamepad;
            changed = true;
        }
        self.plain_link_row(
            &mut flow,
            &help,
            &help_url,
            "packager.opt.gamepad.help",
            OPTION_MARGIN,
            GROUP_MARGIN,
            colors,
        );

        flow.skip_bottom_margin();
        flow.finish();
        if changed {
            self.mark_options_changed();
        }
    }

    // ------------------------------------------------------ cloud options card

    fn cloud_count(&self) -> usize {
        self.project
            .as_ref()
            .map_or(0, |project| project.cloud_variables.len())
    }

    fn cloud_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let reset_label = self.tr("reset.reset");
        let reset = if options::cloud_section_has_reset(self.cloud_count()) {
            Some(("cloud", reset_label.as_str()))
        } else {
            None
        };
        let clicked_reset = card(ui, colors, Some(ACCENT_CLOUD), reset, |ui, width| {
            self.cloud_body(ui, width, colors);
        });
        if clicked_reset && bridge::confirm(&self.tr("reset.confirm")) {
            self.options
                .reset_paths(&self.defaults, &["cloudVariables"]);
            self.drafts.clear();
            self.mark_options_changed();
        }
    }

    fn cloud_body(&mut self, ui: &mut Ui, width: f32, colors: &Colors) {
        let mut flow = Flow::new(ui, width);
        widgets::heading(
            &mut flow,
            &self.tr("options.cloudVariables"),
            2,
            colors.text,
            12.0,
            12.0,
        );
        let cloud_vars = self
            .project
            .as_ref()
            .map(|project| project.cloud_variables.clone())
            .unwrap_or_default();
        let mut changed = false;
        if cloud_vars.is_empty() {
            widgets::paragraph(
                &mut flow,
                &self.tr("options.noCloudVariables"),
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
            flow.skip_bottom_margin();
            flow.finish();
            return;
        }
        let mode_label = self.tr("options.mode");
        let mode_options = vec![
            ("ws".to_owned(), self.tr("options.cloudVariables-ws")),
            ("local".to_owned(), self.tr("options.cloudVariables-local")),
            (String::new(), self.tr("options.cloudVariables-ignore")),
            (
                "custom".to_owned(),
                self.tr("options.cloudVariables-custom"),
            ),
        ];
        let selected = self.options.cloud_variables.mode.clone();
        let (anchor, clicked) = controls::select_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            &mode_label,
            &mode_label,
            &mode_options,
            &selected,
            "packager.select.cloudMode",
            colors,
        );
        self.after_select(
            clicked,
            "cloudMode",
            anchor,
            mode_options,
            selected,
            SelectTarget::CloudMode,
        );

        if options::show_custom_cloud_variables(&self.options.cloud_variables.mode) {
            for variable in &cloud_vars {
                let options = vec![
                    ("ws".to_owned(), self.tr("options.cloudVariables-ws")),
                    ("local".to_owned(), self.tr("options.cloudVariables-local")),
                    (String::new(), self.tr("options.cloudVariables-ignore")),
                ];
                let selected = self
                    .options
                    .cloud_variables
                    .custom
                    .get(variable)
                    .cloned()
                    .unwrap_or_default();
                let id = format!("packager.select.cloudVariable.{variable}");
                let (anchor, clicked) = controls::select_row(
                    &mut flow,
                    OPTION_MARGIN,
                    OPTION_MARGIN,
                    variable,
                    variable,
                    &options,
                    &selected,
                    &id,
                    colors,
                );
                self.after_select(
                    clicked,
                    &format!("cloudVariable.{variable}"),
                    anchor,
                    options,
                    selected,
                    SelectTarget::CloudVariable(variable.clone()),
                );
            }
        }

        if options::show_cloud_host(&self.options.cloud_variables.mode) {
            let label = self.tr("options.cloudVariablesHost");
            let invalid = !valid_cloud_host(&self.options.cloud_variables.cloud_host);
            if controls::text_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                &label,
                &mut self.options.cloud_variables.cloud_host,
                200.0,
                "",
                invalid,
                "packager.opt.cloudHost",
                BoxKind::Text,
                None,
                colors,
            ) {
                changed = true;
            }
        }

        for key in [
            "options.cloudVariables-ws-help",
            "options.cloudVariables-local-help",
            "options.cloudVariables-ignore-help",
            "options.cloudVariables-custom-help",
        ] {
            widgets::paragraph(
                &mut flow,
                &self.tr(key),
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
        }

        let label = self.tr("options.specialCloudBehaviors");
        let help_label = self.tr("options.learnMore");
        let help_url = learn_more("packager/special-cloud-behaviors");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.specialCloudBehaviors",
            &label,
            &label,
            self.options.cloud_variables.special_cloud_behaviors,
            None,
            Some((help_url.as_str(), help_label.as_str())),
            colors,
        ) {
            self.options.cloud_variables.special_cloud_behaviors =
                !self.options.cloud_variables.special_cloud_behaviors;
            changed = true;
        }
        let label = self.tr("options.unsafeCloudBehaviors");
        let help_url = learn_more("packager/special-cloud-behaviors#eval");
        if controls::choice_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            "packager.opt.unsafeCloudBehaviors",
            &label,
            &label,
            self.options.cloud_variables.unsafe_cloud_behaviors,
            None,
            Some((help_url.as_str(), help_label.as_str())),
            colors,
        ) {
            self.options.cloud_variables.unsafe_cloud_behaviors =
                !self.options.cloud_variables.unsafe_cloud_behaviors;
            changed = true;
        }
        if options::show_unsafe_cloud_warning(self.options.cloud_variables.unsafe_cloud_behaviors) {
            controls::warning_box(
                &mut flow,
                &self.tr("options.unsafeCloudBehaviorsWarning"),
                OPTIONS_P_MARGIN,
                OPTIONS_P_MARGIN,
            );
        }
        let hint = i18n::tr(
            &self.locale,
            "options.implicitCloudHint",
            &[("{cloud}", "☁")],
        );
        let rect = widgets::paragraph(&mut flow, &hint, colors.text, OPTIONS_P_MARGIN, false);
        let _ = rect;
        flow.skip_bottom_margin();
        flow.finish();
        if changed {
            self.mark_options_changed();
        }
    }

    // --------------------------------------------------- advanced options card

    fn advanced_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let reset_label = self.tr("reset.reset");
        let clicked_reset = card(
            ui,
            colors,
            Some(ACCENT_ADVANCED),
            Some(("advanced", reset_label.as_str())),
            |ui, width| self.advanced_body(ui, width, colors),
        );
        if clicked_reset && bridge::confirm(&self.tr("reset.confirm")) {
            self.options.reset_paths(
                &self.defaults,
                &[
                    "compiler",
                    "bakeExtensions",
                    "custom",
                    "projectId",
                    "maxTextureDimension",
                ],
            );
            self.drafts.clear();
            self.mark_options_changed();
        }
    }

    fn advanced_body(&mut self, ui: &mut Ui, width: f32, colors: &Colors) {
        let mut flow = Flow::new(ui, width);
        widgets::heading(
            &mut flow,
            &self.tr("options.advancedOptions"),
            2,
            colors.text,
            12.0,
            12.0,
        );
        let summary = self.tr("options.advancedSummary");
        let open = self.open_advanced;
        if disclosure_summary(
            &mut flow,
            "packager.advanced",
            &summary,
            open,
            0.0,
            0.0,
            colors,
        ) {
            self.open_advanced = !self.open_advanced;
        }
        if open {
            let mut changed = false;
            let help_label = self.tr("options.learnMore");
            let label = self.tr("options.enableCompiler");
            let help_url = learn_more("disable-compiler");
            if controls::choice_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                "packager.opt.compilerEnabled",
                &label,
                &label,
                self.options.compiler.enabled,
                None,
                Some((help_url.as_str(), help_label.as_str())),
                colors,
            ) {
                self.options.compiler.enabled = !self.options.compiler.enabled;
                changed = true;
            }
            let label = self.tr("options.warpTimer");
            let help_url = learn_more("warp-timer");
            if controls::choice_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                "packager.opt.warpTimer",
                &label,
                &label,
                self.options.compiler.warp_timer,
                None,
                Some((help_url.as_str(), help_label.as_str())),
                colors,
            ) {
                self.options.compiler.warp_timer = !self.options.compiler.warp_timer;
                changed = true;
            }
            let label = self.tr("options.bakeExtensions");
            if controls::choice_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                "packager.opt.bakeExtensions",
                &label,
                &label,
                self.options.bake_extensions,
                None,
                None,
                colors,
            ) {
                self.options.bake_extensions = !self.options.bake_extensions;
                changed = true;
            }
            let label = self.tr("options.customCSS");
            if controls::textarea_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                &label,
                &mut self.options.custom.css,
                "packager.opt.customCss",
                colors,
            ) {
                changed = true;
            }
            let label = self.tr("options.customJS");
            if controls::textarea_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                &label,
                &mut self.options.custom.js,
                "packager.opt.customJs",
                colors,
            ) {
                changed = true;
            }
            let label = self.tr("options.projectId");
            if controls::text_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                &label,
                &mut self.options.project_id,
                200.0,
                "",
                false,
                "packager.opt.projectId",
                BoxKind::Text,
                None,
                colors,
            ) {
                changed = true;
            }
            widgets::paragraph(
                &mut flow,
                &self.tr("options.projectIdHelp"),
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
            let label = self.tr("options.packagedRuntime");
            if controls::choice_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                "packager.opt.packagedRuntime",
                &label,
                &label,
                self.options.packaged_runtime,
                None,
                None,
                colors,
            ) {
                self.options.packaged_runtime = !self.options.packaged_runtime;
                changed = true;
            }
            let label = self.tr("options.maxTextureDimension");
            let checked = self.options.max_texture_dimension != self.defaults.max_texture_dimension;
            if controls::choice_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                "packager.opt.maxTextureDimension",
                &label,
                &label,
                checked,
                None,
                None,
                colors,
            ) {
                self.options.max_texture_dimension = if checked {
                    self.defaults.max_texture_dimension
                } else {
                    JsNumber(self.defaults.max_texture_dimension.get() * 2.0)
                };
                changed = true;
            }
            if changed {
                self.mark_options_changed();
            }
        }
        flow.finish();
    }

    // ------------------------------------------------- environment options card

    fn environment_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let reset_label = self.tr("reset.reset");
        let clicked_reset = card(
            ui,
            colors,
            Some(ACCENT_ENVIRONMENT),
            Some(("environment", reset_label.as_str())),
            |ui, width| self.environment_body(ui, width, colors),
        );
        if clicked_reset && bridge::confirm(&self.tr("reset.confirm")) {
            self.options.reset_paths(&self.defaults, &["target"]);
            self.drafts.clear();
            self.mark_options_changed();
        }
    }

    fn environment_body(&mut self, ui: &mut Ui, width: f32, colors: &Colors) {
        let mut flow = Flow::new(ui, width);
        widgets::heading(
            &mut flow,
            &self.tr("options.environment"),
            2,
            colors.text,
            12.0,
            12.0,
        );
        let mut changed = false;
        let group = "packager.environment";

        // First `.group` (margin: 12px 0): Plain HTML / Zip.
        let entries = [
            ("html", self.tr("options.html")),
            ("zip", self.tr("options.zip")),
        ];
        for (index, (value, label)) in entries.into_iter().enumerate() {
            let first = index == 0;
            let last = index == 1;
            changed |= target_radio(
                &mut flow,
                &mut self.options.target,
                &format!("packager.opt.target.{value}"),
                &label,
                value,
                group,
                if first { GROUP_MARGIN } else { OPTION_MARGIN },
                if last { GROUP_MARGIN } else { OPTION_MARGIN },
                colors,
            );
        }

        // Second `.group`: Electron Windows 32-bit, WKWebView, Electron Linux 64-bit.
        let second_group = [
            (
                "electron-win32",
                i18n::tr(
                    &self.locale,
                    "options.application-win32",
                    &[("{type}", "Electron")],
                ),
            ),
            (
                "webview-mac",
                i18n::tr(
                    &self.locale,
                    "options.application-mac",
                    &[("{type}", "WKWebView")],
                ),
            ),
            (
                "electron-linux64",
                i18n::tr(
                    &self.locale,
                    "options.application-linux64",
                    &[("{type}", "Electron")],
                ),
            ),
        ];
        let count = second_group.len();
        for (index, (value, label)) in second_group.into_iter().enumerate() {
            changed |= target_radio(
                &mut flow,
                &mut self.options.target,
                &format!("packager.opt.target.{value}"),
                &label,
                value,
                group,
                if index == 0 {
                    GROUP_MARGIN
                } else {
                    OPTION_MARGIN
                },
                if index + 1 == count {
                    GROUP_MARGIN
                } else {
                    OPTION_MARGIN
                },
                colors,
            );
        }

        // `details` (Other environments); open state is fixed at project load.
        let summary = self.tr("options.otherEnvironments");
        let open = self.open_other_env;
        if disclosure_summary(
            &mut flow,
            "packager.otherEnvironments",
            &summary,
            open,
            0.0,
            0.0,
            colors,
        ) {
            self.open_other_env = !self.open_other_env;
        }
        if open {
            widgets::paragraph(
                &mut flow,
                &self.tr("options.otherEnvironmentsHelp"),
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
            // zip-one-asset in its own single-item `.group`.
            let label = self.tr("options.zip-one-asset");
            changed |= target_radio(
                &mut flow,
                &mut self.options.target,
                "packager.opt.target.zip-one-asset",
                &label,
                "zip-one-asset",
                group,
                GROUP_MARGIN,
                GROUP_MARGIN,
                colors,
            );

            let electron_entries = [
                ("electron-win64", "options.application-win64", "Electron"),
                (
                    "electron-win-arm",
                    "options.application-win-arm",
                    "Electron",
                ),
                ("electron-mac", "options.application-mac", "Electron"),
                (
                    "electron-linux-arm32",
                    "options.application-linux-arm32",
                    "Electron",
                ),
                (
                    "electron-linux-arm64",
                    "options.application-linux-arm64",
                    "Electron",
                ),
            ];
            let count = electron_entries.len();
            for (index, (value, key, kind)) in electron_entries.into_iter().enumerate() {
                let label = i18n::tr(&self.locale, key, &[("{type}", kind)]);
                changed |= target_radio(
                    &mut flow,
                    &mut self.options.target,
                    &format!("packager.opt.target.{value}"),
                    &label,
                    value,
                    group,
                    if index == 0 {
                        GROUP_MARGIN
                    } else {
                        OPTION_MARGIN
                    },
                    if index + 1 == count {
                        GROUP_MARGIN
                    } else {
                        OPTION_MARGIN
                    },
                    colors,
                );
            }

            let nwjs_entries = [
                ("nwjs-win32", "options.application-win32", "NW.js"),
                ("nwjs-win64", "options.application-win64", "NW.js"),
                ("nwjs-mac", "options.application-mac", "NW.js"),
                ("nwjs-linux-x64", "options.application-linux64", "NW.js"),
            ];
            let count = nwjs_entries.len();
            for (index, (value, key, kind)) in nwjs_entries.into_iter().enumerate() {
                let label = i18n::tr(&self.locale, key, &[("{type}", kind)]);
                changed |= target_radio(
                    &mut flow,
                    &mut self.options.target,
                    &format!("packager.opt.target.{value}"),
                    &label,
                    value,
                    group,
                    if index == 0 {
                        GROUP_MARGIN
                    } else {
                        OPTION_MARGIN
                    },
                    if index + 1 == count {
                        GROUP_MARGIN
                    } else {
                        OPTION_MARGIN
                    },
                    colors,
                );
            }
        }
        flow.finish();
        if changed {
            self.mark_options_changed();
        }
    }

    // ---------------------------------------------- application / zip options

    fn app_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let reset_label = self.tr("reset.reset");
        let reset = if options::can_reset_app_section(&self.options.target) {
            Some(("app", reset_label.as_str()))
        } else {
            None
        };
        let clicked_reset = card(ui, colors, Some(ACCENT_APP), reset, |ui, width| {
            self.app_body(ui, width, colors);
        });
        if clicked_reset && bridge::confirm(&self.tr("reset.confirm")) {
            self.options.reset_paths(
                &self.defaults,
                &[
                    "app.packageName",
                    "app.windowMode",
                    "app.escapeBehavior",
                    "app.backgroundThrottling",
                ],
            );
            self.drafts.clear();
            self.mark_options_changed();
        }
    }

    fn app_body(&mut self, ui: &mut Ui, width: f32, colors: &Colors) {
        let mut flow = Flow::new(ui, width);
        let mut changed = false;
        if self.options.target.starts_with("zip") {
            widgets::heading(&mut flow, "Zip", 2, colors.text, 12.0, 12.0);
            widgets::paragraph(
                &mut flow,
                "The zip environment is intended to be used for publishing to a website. Other uses such as sending your project to a friend over a chat app or email should use \"Plain HTML\" instead as zip will not work.",
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
            flow.finish();
            return;
        }

        widgets::heading(
            &mut flow,
            &self.tr("options.applicationSettings"),
            2,
            colors.text,
            12.0,
            12.0,
        );
        let label = self.tr("options.packageName");
        let invalid = !valid_package_name(&self.options.app.package_name);
        if controls::text_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            &label,
            &mut self.options.app.package_name,
            200.0,
            "",
            invalid,
            "packager.opt.packageName",
            BoxKind::Text,
            None,
            colors,
        ) {
            changed = true;
        }
        widgets::paragraph(
            &mut flow,
            &self.tr("options.packageNameHelp"),
            colors.text,
            OPTIONS_P_MARGIN,
            false,
        );

        let label = self.tr("options.version");
        let invalid = !valid_version(&self.options.app.version);
        if controls::text_row(
            &mut flow,
            OPTION_MARGIN,
            OPTION_MARGIN,
            &label,
            &mut self.options.app.version,
            200.0,
            "1.0.0",
            invalid,
            "packager.opt.version",
            BoxKind::Text,
            None,
            colors,
        ) {
            changed = true;
        }
        widgets::paragraph(
            &mut flow,
            &self.tr("options.versionHelp"),
            colors.text,
            OPTIONS_P_MARGIN,
            false,
        );

        if options::target_is_electron(&self.options.target) {
            let label = self.tr("options.initalWindowSize");
            let options = vec![
                ("window".to_owned(), self.tr("options.startWindow")),
                ("maximize".to_owned(), self.tr("options.startMaximized")),
                ("fullscreen".to_owned(), self.tr("options.startFullscreen")),
            ];
            let selected = self.options.app.window_mode.clone();
            let (anchor, clicked) = controls::select_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                &label,
                &label,
                &options,
                &selected,
                "packager.select.windowMode",
                colors,
            );
            self.after_select(
                clicked,
                "windowMode",
                anchor,
                options,
                selected,
                SelectTarget::WindowMode,
            );

            let label = self.tr("options.escapeBehavior");
            let options = vec![
                (
                    "unfullscreen-only".to_owned(),
                    self.tr("options.unFullscreenOnly"),
                ),
                ("exit-only".to_owned(), self.tr("options.exitOnly")),
                (
                    "unfullscreen-or-exit".to_owned(),
                    self.tr("options.unFullscreenOrExit"),
                ),
                ("nothing".to_owned(), self.tr("options.doNothing")),
            ];
            let selected = self.options.app.escape_behavior.clone();
            let (anchor, clicked) = controls::select_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                &label,
                &label,
                &options,
                &selected,
                "packager.select.escapeBehavior",
                colors,
            );
            self.after_select(
                clicked,
                "escapeBehavior",
                anchor,
                options,
                selected,
                SelectTarget::EscapeBehavior,
            );

            let label = self.tr("options.windowControls");
            let options = vec![
                ("default".to_owned(), self.tr("options.defaultControls")),
                ("frameless".to_owned(), self.tr("options.noControls")),
            ];
            let selected = self.options.app.window_controls.clone();
            let (anchor, clicked) = controls::select_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                &label,
                &label,
                &options,
                &selected,
                "packager.select.windowControls",
                colors,
            );
            self.after_select(
                clicked,
                "windowControls",
                anchor,
                options,
                selected,
                SelectTarget::WindowControls,
            );

            let label = self.tr("options.backgroundThrottling");
            if controls::choice_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                "packager.opt.backgroundThrottling",
                &label,
                &label,
                self.options.app.background_throttling,
                None,
                None,
                colors,
            ) {
                self.options.app.background_throttling = !self.options.app.background_throttling;
                changed = true;
            }
        }

        controls::warning_with_list(
            &mut flow,
            0.0,
            0.0,
            "Creating native applications for specific platforms is discouraged. In most cases, Plain HTML or Zip will have numerous advantages:",
            &[
                "Can be run directly from a website on any platform, even phones".into(),
                "Users are significantly less likely to be suspicious of a virus".into(),
                "Significantly smaller file size".into(),
                "Can still be downloaded locally and run offline".into(),
            ],
            "If you don't truly need to make a self-contained application for each platform (we understand there are some cases where this is necessary), we recommend you don't.",
        );

        if self.options.target.contains("win") {
            widgets::heading(&mut flow, "Windows", 2, colors.text, 12.0, 12.0);
            widgets::paragraph(
                &mut flow,
                "All Windows applications generated by this site are unsigned, so users will see SmartScreen warnings when they try to run it for the first time. They can bypass these warnings by pressing \"More info\" then \"Run anyways\".",
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
            let tokens = vec![
                Token {
                    text: "To change the icon of the executable file or create an installer program, download and run ".into(),
                    link: None,
                },
                Token {
                    text: "TurboWarp Packager Extras".into(),
                    link: Some("https://github.com/TurboWarp/packager-extras/releases".into()),
                },
                Token {
                    text: " and select the output of this website.".into(),
                    link: None,
                },
            ];
            if let Some(url) = controls::rich_paragraph(
                &mut flow,
                OPTIONS_P_MARGIN,
                OPTIONS_P_MARGIN,
                &tokens,
                colors.text,
                colors.link,
                "packager.app.winExtras",
                colors,
            ) {
                bridge::open_url(&url);
            }
        } else if self.options.target.contains("mac") {
            widgets::heading(&mut flow, "macOS", 2, colors.text, 12.0, 12.0);
            widgets::paragraph(
                &mut flow,
                "Due to Apple policy, packaging for their platforms is troublesome. You either have to:",
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
            controls::bullet_list(
                &mut flow,
                16.0,
                16.0,
                &[
                    "Instruct users to ignore scary Gatekeeper warnings by opening Finder > Navigating to the application > Right click > Open > Open. This website generates applications that require this workaround.".into(),
                    "Or pay Apple $100/year for a developer account to sign and notarize the app (very involved process; reach out in feedback for more information)".into(),
                ],
                colors,
            );
        } else if self.options.target.contains("linux") {
            widgets::heading(&mut flow, "Linux", 2, colors.text, 12.0, 12.0);
            widgets::paragraph(
                &mut flow,
                "Linux support is still experimental.",
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
        }

        if options::target_is_electron(&self.options.target) {
            widgets::heading(&mut flow, "Electron", 2, colors.text, 12.0, 12.0);
            widgets::paragraph(
                &mut flow,
                "The Electron environment works by embedding a copy of Chromium (the open source part of Google Chrome) along with your project, which means the app will be very large.",
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
            if self.options.target.contains("win") {
                if self.options.target.contains("32") {
                    widgets::paragraph(
                        &mut flow,
                        "Note: You have selected the 32-bit or 64-bit mode. This maximizes device compatibility but limits the amount of memory the app can use. If you encounter crashes, try going into \"Other environments\" and using the 64-bit only mode instead.",
                        colors.text,
                        OPTIONS_P_MARGIN,
                        false,
                    );
                }
            } else if self.options.target.contains("mac") {
                widgets::paragraph(
                    &mut flow,
                    "On macOS, the app will run natively on both Intel Silicon and Apple Silicon Macs.",
                    colors.text,
                    OPTIONS_P_MARGIN,
                    false,
                );
            } else if self.options.target.contains("linux") {
                let tokens = vec![
                    Token {
                        text: "On Linux, the application can be started by running ".into(),
                        link: None,
                    },
                    Token {
                        text: "start.sh".into(),
                        link: None,
                    },
                ];
                // `<code>start.sh</code>`: render it in a monospace-ish slot.
                let _ = tokens;
                let label = "On Linux, the application can be started by running start.sh";
                widgets::paragraph(&mut flow, label, colors.text, OPTIONS_P_MARGIN, false);
            }
        } else if options::target_is_nwjs(&self.options.target) {
            widgets::heading(&mut flow, "NW.js", 2, colors.text, 12.0, 12.0);
            widgets::paragraph(
                &mut flow,
                "The NW.js environment works by embedding a copy of Chromium (the open source part of Google Chrome) along with your project, which means the app will be very large.",
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
            let tokens = vec![
                Token { text: "For further help and steps, see ".into(), link: None },
                Token { text: "NW.js Documentation".into(), link: Some("https://docs.nwjs.io/en/latest/For%20Users/Package%20and%20Distribute/#linux".into()) },
                Token { text: ".".into(), link: None },
            ];
            if let Some(url) = controls::rich_paragraph(
                &mut flow,
                OPTIONS_P_MARGIN,
                OPTIONS_P_MARGIN,
                &tokens,
                colors.text,
                colors.link,
                "packager.app.nwjsDocs",
                colors,
            ) {
                bridge::open_url(&url);
            }
            if self.options.target.contains("mac") {
                widgets::paragraph(
                    &mut flow,
                    "On macOS, the app will run using Rosetta on Apple Silicon Macs.",
                    colors.text,
                    OPTIONS_P_MARGIN,
                    false,
                );
            }
        } else if options::target_is_wkwebview(&self.options.target) {
            widgets::heading(&mut flow, "WKWebView", 2, colors.text, 12.0, 12.0);
            for para in [
                "WKWebView is the preferred way to package for macOS. It will be hundreds of MB smaller than the other macOS-specific environments and typically run the fastest.",
                "The app will run natively on both Intel and Apple silicon Macs running macOS 10.13 or later.",
                "Note that:",
            ] {
                widgets::paragraph(&mut flow, para, colors.text, OPTIONS_P_MARGIN, false);
            }
            controls::bullet_list(
                &mut flow,
                16.0,
                16.0,
                &[
                    "Video sensing and loudness blocks will only work in macOS 12 or later.".into(),
                    "Pointer lock will not work.".into(),
                    "Extremely large projects might not work properly.".into(),
                ],
                colors,
            );
            widgets::paragraph(
                &mut flow,
                "Use the \"Electron macOS Application\" (inside Other environments) or \"Plain HTML\" environments instead if you encounter these issues.",
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
        }
        flow.skip_bottom_margin();
        flow.finish();
        if changed {
            self.mark_options_changed();
        }
    }

    // ------------------------------------------------------ steamworks card

    fn steamworks_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let reset_label = self.tr("reset.reset");
        let clicked_reset = card(
            ui,
            colors,
            Some(ACCENT_STEAMWORKS),
            Some(("steamworks", reset_label.as_str())),
            |ui, width| self.steamworks_body(ui, width, colors),
        );
        if clicked_reset && bridge::confirm(&self.tr("reset.confirm")) {
            self.options.reset_paths(&self.defaults, &["steamworks"]);
            self.drafts.clear();
            self.mark_options_changed();
        }
    }

    fn steamworks_body(&mut self, ui: &mut Ui, width: f32, colors: &Colors) {
        let mut flow = Flow::new(ui, width);
        widgets::heading(
            &mut flow,
            &self.tr("options.steamworksExtension"),
            2,
            colors.text,
            12.0,
            12.0,
        );
        let mut changed = false;
        let available = options::steamworks_available(&self.options.target);
        if available {
            let available_text = i18n::tr(
                &self.locale,
                "options.steamworksAvailable",
                &[("{n}", "480")],
            );
            widgets::paragraph(
                &mut flow,
                &available_text,
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
            let label = self.tr("options.steamworksAppId");
            let invalid = !valid_app_id(&self.options.steamworks.app_id);
            if controls::text_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                &label,
                &mut self.options.steamworks.app_id,
                200.0,
                "",
                invalid,
                "packager.opt.steamAppId",
                BoxKind::Text,
                None,
                colors,
            ) {
                changed = true;
            }
            let label = self.tr("options.steamworksOnError");
            let options = vec![
                ("ignore".to_owned(), self.tr("options.steamworksIgnore")),
                ("warning".to_owned(), self.tr("options.steamworksWarning")),
                ("error".to_owned(), self.tr("options.steamworksError")),
            ];
            let selected = self.options.steamworks.on_error.clone();
            let (anchor, clicked) = controls::select_row(
                &mut flow,
                OPTION_MARGIN,
                OPTION_MARGIN,
                &label,
                &label,
                &options,
                &selected,
                "packager.select.steamOnError",
                colors,
            );
            self.after_select(
                clicked,
                "steamOnError",
                anchor,
                options,
                selected,
                SelectTarget::SteamOnError,
            );
            if options::steamworks_mac_warning(&self.options.target) {
                controls::warning_box(
                    &mut flow,
                    &self.tr("options.steamworksMacWarning"),
                    OPTIONS_P_MARGIN,
                    OPTIONS_P_MARGIN,
                );
            }
        } else {
            widgets::paragraph(
                &mut flow,
                &self.tr("options.steamworksUnavailable"),
                colors.text,
                OPTIONS_P_MARGIN,
                false,
            );
            let win64 = i18n::tr(
                &self.locale,
                "options.application-win64",
                &[("{type}", "Electron")],
            );
            let mac = i18n::tr(
                &self.locale,
                "options.application-mac",
                &[("{type}", "Electron")],
            );
            let linux64 = i18n::tr(
                &self.locale,
                "options.application-linux64",
                &[("{type}", "Electron")],
            );
            let mac_warning = self.tr("options.steamworksMacWarning");
            controls::bullet_list(
                &mut flow,
                16.0,
                16.0,
                &[win64, format!("{mac}\n{mac_warning}"), linux64],
                colors,
            );
        }
        let link_label = self.tr("options.steamworksDocumentation");
        let tokens = vec![Token {
            text: link_label,
            link: Some("https://extensions.turbowarp.org/steamworks".into()),
        }];
        if let Some(url) = controls::rich_paragraph(
            &mut flow,
            OPTIONS_P_MARGIN,
            OPTIONS_P_MARGIN,
            &tokens,
            colors.text,
            colors.link,
            "packager.steamworksDoc",
            colors,
        ) {
            bridge::open_url(&url);
        }
        flow.skip_bottom_margin();
        flow.finish();
        if changed {
            self.mark_options_changed();
        }
    }

    // ---------------------------------------------------------- action cards

    fn actions_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let export_label = self.tr("options.export");
        let import_label = self.tr("options.import");
        let reset_label = self.tr("options.resetAll");
        let mut clicked_action: Option<&'static str> = None;
        card(ui, colors, None, None, |ui, width| {
            let export_size = widgets::button_size(ui, &export_label);
            let import_size = widgets::button_size(ui, &import_label);
            let reset_size = widgets::button_size(ui, &reset_label);
            let row_h = export_size.y.max(import_size.y).max(reset_size.y);
            let (row, _) = ui.allocate_exact_size(vec2(width, row_h), Sense::hover());
            let export_rect = Rect::from_min_size(row.min, export_size);
            let export_id = ui.make_persistent_id("packager-export");
            let er = widgets::button(
                ui,
                export_rect,
                export_id,
                &export_label,
                SECONDARY_BUTTON,
                colors,
            );
            if rw_theme::a11y::enabled() {
                rw_theme::a11y::button(
                    ui.ctx(),
                    "packager.actions.export",
                    &export_label,
                    export_rect,
                );
            }
            if er.clicked() {
                clicked_action = Some("export");
            }
            let import_rect =
                Rect::from_min_size(pos2(export_rect.right() + 4.0, row.top()), import_size);
            let import_id = ui.make_persistent_id("packager-import");
            let ir = widgets::button(
                ui,
                import_rect,
                import_id,
                &import_label,
                SECONDARY_BUTTON,
                colors,
            );
            if rw_theme::a11y::enabled() {
                rw_theme::a11y::button(
                    ui.ctx(),
                    "packager.actions.import",
                    &import_label,
                    import_rect,
                );
            }
            if ir.clicked() {
                clicked_action = Some("import");
            }
            let reset_rect =
                Rect::from_min_size(pos2(row.right() - reset_size.x, row.top()), reset_size);
            let reset_id = ui.make_persistent_id("packager-reset-all");
            let rr = widgets::button(
                ui,
                reset_rect,
                reset_id,
                &reset_label,
                DANGER_BUTTON,
                colors,
            );
            if rw_theme::a11y::enabled() {
                rw_theme::a11y::button(
                    ui.ctx(),
                    "packager.actions.resetAll",
                    &reset_label,
                    reset_rect,
                );
            }
            if rr.clicked() {
                clicked_action = Some("resetAll");
            }
        });
        match clicked_action {
            Some("export") => {
                let json = self.options.to_json();
                bridge::export_settings(&json);
            }
            Some("import") => bridge::import_settings(),
            Some("resetAll") => {
                if bridge::confirm(&self.tr("reset.confirmAll")) {
                    self.options.reset_all(&self.defaults);
                    self.images.clear();
                    self.drafts.clear();
                    bridge::clear_image("icon");
                    bridge::clear_image("cursor");
                    bridge::clear_image("loading");
                    self.mark_options_changed();
                }
            }
            _ => {}
        }
    }

    fn package_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let package_label = self.tr("options.package");
        let preview_label = self.tr("options.preview");
        let mut clicked_action: Option<&'static str> = None;
        card(ui, colors, None, None, |ui, width| {
            let package_size = widgets::button_size(ui, &package_label);
            let preview_size = widgets::button_size(ui, &preview_label);
            let row_h = package_size.y.max(preview_size.y);
            let (row, _) = ui.allocate_exact_size(vec2(width, row_h), Sense::hover());
            let package_rect = Rect::from_min_size(row.min, package_size);
            let package_id = ui.make_persistent_id("packager-package");
            let pr = widgets::button(
                ui,
                package_rect,
                package_id,
                &package_label,
                ACCENT_INTRO,
                colors,
            );
            if rw_theme::a11y::enabled() {
                rw_theme::a11y::button(
                    ui.ctx(),
                    "packager.actions.package",
                    &package_label,
                    package_rect,
                );
            }
            if pr.clicked() {
                clicked_action = Some("package");
            }
            let preview_rect =
                Rect::from_min_size(pos2(package_rect.right() + 4.0, row.top()), preview_size);
            let preview_id = ui.make_persistent_id("packager-preview");
            let vr = widgets::button(
                ui,
                preview_rect,
                preview_id,
                &preview_label,
                SECONDARY_BUTTON,
                colors,
            );
            if rw_theme::a11y::enabled() {
                rw_theme::a11y::button(
                    ui.ctx(),
                    "packager.actions.preview",
                    &preview_label,
                    preview_rect,
                );
            }
            if vr.clicked() {
                clicked_action = Some("preview");
            }
        });
        match clicked_action {
            Some("package") => {
                self.result = None;
                bridge::pack(&self.options.to_json());
            }
            Some("preview") => {
                self.result = None;
                // Preview always packages as plain HTML (`PackagerOptions.svelte:183-184`).
                let mut options = self.options.clone();
                options.target = "html".into();
                bridge::preview(&options.to_json());
            }
            _ => {}
        }
    }

    fn result_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let Some(result) = self.result.clone() else {
            return;
        };
        let label = i18n::tr(
            &self.locale,
            "downloads.link",
            &[
                ("{size}", &format!("{:.2}MB", result.size / 1000.0 / 1000.0)),
                ("{filename}", &result.filename),
            ],
        );
        let mut clicked = false;
        center_card(ui, colors, None, |ui, rect| {
            let style = colors.normal();
            let layout = text::layout(
                ui.ctx(),
                &label,
                style,
                Overflow::Ellipsis(rect.width().max(1.0)),
            );
            let link_w = layout.size.x;
            let link_rect = Rect::from_min_size(
                pos2(
                    rect.center().x - link_w / 2.0,
                    rect.center().y - layout.size.y / 2.0,
                ),
                layout.size,
            );
            let resp = ui
                .interact(
                    link_rect,
                    ui.make_persistent_id("packager-download"),
                    Sense::click(),
                )
                .on_hover_cursor(CursorIcon::PointingHand);
            let color = if resp.is_pointer_button_down_on() {
                colors.active_link
            } else {
                colors.link
            };
            layout.paint(ui.painter(), link_rect.min, color);
            ui.painter().line_segment(
                [
                    pos2(link_rect.left(), link_rect.bottom() - 1.5),
                    pos2(link_rect.right(), link_rect.bottom() - 1.5),
                ],
                Stroke::new(1.0, color),
            );
            if rw_theme::a11y::enabled() {
                rw_theme::a11y::link(
                    ui.ctx(),
                    "packager.download.link",
                    &label,
                    "download",
                    link_rect,
                );
            }
            if resp.clicked() {
                clicked = true;
            }
        });
        if clicked {
            bridge::download_again();
        }
    }

    fn downloads_placeholder_card(&mut self, ui: &mut Ui, colors: &Colors) {
        let label = self.tr("options.downloadsWillAppearHere");
        center_card(ui, colors, None, |ui, rect| {
            let layout =
                widgets::wrap_layout(ui, &label, TextStyle::gui(16.0).italic(), rect.width());
            widgets::paint_center(ui.painter(), rect, &layout, colors.text);
        });
    }

    fn footer(&mut self, ui: &mut Ui, width: f32, colors: &Colors) {
        let mut clicked_link: Option<String> = None;
        {
            let mut flow = Flow::new(ui, width);
            let items = vec![
                (self.tr("p4.privacy"), PRIVACY_POLICY.to_owned()),
                (self.tr("p4.feedback"), FEEDBACK_GITHUB.to_owned()),
                (self.tr("p4.sourceCode"), SOURCE_CODE.to_owned()),
            ];
            if let Some(url) = controls::centered_link_row(
                &mut flow,
                0.0,
                0.0,
                &items,
                colors,
                "packager.footer.links",
            ) {
                clicked_link = Some(url);
            }
            let docs = self.tr("p4.documentation");
            if controls::centered_link(
                &mut flow,
                12.0,
                0.0,
                &docs,
                DOCUMENTATION,
                colors,
                "packager.footer.docs",
            ) {
                clicked_link = Some(DOCUMENTATION.to_owned());
            }
            flow.finish();

            // Theme select.
            let mut theme_flow = Flow::new(ui, width);
            let theme_options = vec![
                ("system".to_owned(), self.tr("theme.system")),
                ("light".to_owned(), self.tr("theme.light")),
                ("dark".to_owned(), self.tr("theme.dark")),
            ];
            let theme_selected = self.theme_pref.clone();
            let (anchor, clicked) = controls::centered_select(
                &mut theme_flow,
                12.0,
                0.0,
                &theme_options,
                &theme_selected,
                "packager.select.footer.theme",
                colors,
            );
            self.after_select(
                clicked,
                "footer.theme",
                anchor,
                theme_options,
                theme_selected,
                SelectTarget::Theme,
            );
            theme_flow.finish();

            // Locale select.
            let mut locale_flow = Flow::new(ui, width);
            let locale_options: Vec<(String, String)> = i18n::locale_codes()
                .map(|(code, name)| {
                    (
                        code.to_owned(),
                        if name.is_empty() {
                            code.to_owned()
                        } else {
                            name.to_owned()
                        },
                    )
                })
                .collect();
            let locale_selected = self.locale.clone();
            let (anchor, clicked) = controls::centered_select(
                &mut locale_flow,
                12.0,
                0.0,
                &locale_options,
                &locale_selected,
                "packager.select.footer.locale",
                colors,
            );
            self.after_select(
                clicked,
                "footer.locale",
                anchor,
                locale_options,
                locale_selected,
                SelectTarget::Locale,
            );
            locale_flow.finish();
        }
        if let Some(url) = clicked_link {
            bridge::open_url(&url);
        }
    }

    // ----------------------------------------------------------- select popup

    #[allow(clippy::too_many_arguments)]
    fn after_select(
        &mut self,
        clicked: bool,
        key: &str,
        anchor: Rect,
        options: Vec<(String, String)>,
        selected: String,
        target: SelectTarget,
    ) {
        let id = format!("packager.select.{key}");
        if clicked {
            if self.open_select.as_deref() == Some(id.as_str()) {
                self.open_select = None;
                self.select_info = None;
            } else {
                self.open_select = Some(id.clone());
                self.open_color = None;
                self.select_info = Some(SelectInfo {
                    id,
                    anchor,
                    options,
                    selected,
                    target,
                });
            }
        } else if self.open_select.as_deref() == Some(id.as_str()) {
            self.select_info = Some(SelectInfo {
                id,
                anchor,
                options,
                selected,
                target,
            });
        }
    }

    fn show_select_popup(&mut self, ctx: &egui::Context, colors: &Colors) {
        let Some(info) = self.select_info.take() else {
            if self.open_select.is_some() {
                // The select disappeared (e.g. its conditional section collapsed).
                self.open_select = None;
            }
            return;
        };
        if self.open_select.as_deref() != Some(info.id.as_str()) {
            return;
        }
        let item_h = 22.0;
        let max_label = info
            .options
            .iter()
            .map(|(_, label)| text::measure_width(ctx, label, colors.select_text()))
            .fold(0.0_f32, f32::max);
        let popup_w = (max_label + 22.0).max(info.anchor.width()).max(80.0);
        let popup_h = info.options.len() as f32 * item_h + 6.0;
        let screen = ctx.content_rect();
        let mut pos = pos2(info.anchor.left(), info.anchor.bottom() + 1.0);
        if pos.y + popup_h > screen.bottom() - 4.0 {
            pos.y = (info.anchor.top() - popup_h - 1.0).max(4.0);
        }
        pos.x = pos.x.min(screen.right() - popup_w - 4.0).max(4.0);
        let mut chosen: Option<(SelectTarget, String)> = None;
        let shadow = Shadow {
            offset: [0, 2],
            blur: 6,
            spread: 0,
            color: Color32::from_rgba_unmultiplied(0, 0, 0, 70),
        };
        let border = if colors.dark {
            Color32::from_rgb(0x88, 0x88, 0x88)
        } else {
            Color32::from_rgb(0x76, 0x76, 0x76)
        };
        let area = egui::Area::new(Id::unique("packager-select-popup"))
            .order(egui::Order::Foreground)
            .fixed_pos(pos)
            .constrain(true)
            .show(ctx, |ui| {
                Frame::new()
                    .fill(colors.input_bg)
                    .stroke(Stroke::new(1.0, border))
                    .corner_radius(3)
                    .inner_margin(Margin::same(2))
                    .shadow(shadow)
                    .show(ui, |ui| {
                        ui.spacing_mut().item_spacing = Vec2::ZERO;
                        ui.set_width(popup_w);
                        let mut y = ui.cursor().top();
                        for (index, (value, label)) in info.options.iter().enumerate() {
                            let rect = Rect::from_min_size(
                                pos2(ui.cursor().left(), y),
                                vec2(popup_w, item_h),
                            );
                            let id = ui.make_persistent_id(("select-option", &info.id, index));
                            let resp = ui
                                .interact(rect, id, Sense::click())
                                .on_hover_cursor(CursorIcon::PointingHand);
                            let selected = *value == info.selected;
                            if selected {
                                let bg = if colors.dark {
                                    Color32::from_rgb(0x2b, 0x57, 0x9a)
                                } else {
                                    Color32::from_rgb(0x00, 0x78, 0xd4)
                                };
                                ui.painter().rect_filled(rect, 0.0, bg);
                            } else if resp.hovered() {
                                let bg = if colors.dark {
                                    Color32::from_rgb(0x3a, 0x3a, 0x3a)
                                } else {
                                    Color32::from_rgb(0xcc, 0xe8, 0xff)
                                };
                                ui.painter().rect_filled(rect, 0.0, bg);
                            }
                            let layout = text::layout(
                                ui.ctx(),
                                label,
                                colors.select_text(),
                                Overflow::Visible,
                            );
                            layout.paint(
                                ui.painter(),
                                pos2(rect.left() + 8.0, rect.center().y - layout.size.y / 2.0),
                                if selected {
                                    Color32::WHITE
                                } else {
                                    colors.input_fg
                                },
                            );
                            if rw_theme::a11y::enabled() {
                                rw_theme::a11y::radio(
                                    ui.ctx(),
                                    &format!("{}.option.{index}", info.id),
                                    label,
                                    &info.id,
                                    rect,
                                    selected,
                                    false,
                                );
                            }
                            if resp.clicked() {
                                chosen = Some((info.target.clone(), value.clone()));
                            }
                            y += item_h;
                        }
                        let _ =
                            ui.allocate_space(vec2(popup_w, item_h * info.options.len() as f32));
                    });
            });
        let popup_rect = area.response.rect;
        let pointer = ctx.input(|input| {
            (
                input.pointer.any_click(),
                input.pointer.interact_pos(),
                input.key_pressed(egui::Key::Escape),
            )
        });
        let mut close = pointer.2;
        if pointer.0
            && let Some(pos) = pointer.1
            && !popup_rect.contains(pos)
            && !info.anchor.contains(pos)
        {
            close = true;
        }
        if let Some((target, value)) = chosen {
            self.apply_select(ctx, target, value);
            close = true;
        }
        if close {
            self.open_select = None;
            self.select_info = None;
        }
    }

    // ------------------------------------------------------------ color popup

    fn show_color_popup(&mut self, ctx: &egui::Context, colors: &Colors) {
        let Some(mut popup) = self.open_color.take() else {
            return;
        };
        let mut changed_hex: Option<String> = None;
        let mut changed = false;
        let popup_w = 220.0;
        let screen = ctx.content_rect();
        let popup_h = 250.0;
        let mut pos = pos2(popup.anchor.left(), popup.anchor.bottom() + 4.0);
        if pos.y + popup_h > screen.bottom() - 4.0 {
            pos.y = (popup.anchor.top() - popup_h - 4.0).max(4.0);
        }
        pos.x = pos.x.min(screen.right() - popup_w - 4.0).max(4.0);
        let shadow = Shadow {
            offset: [0, 2],
            blur: 8,
            spread: 0,
            color: Color32::from_rgba_unmultiplied(0, 0, 0, 70),
        };
        let border = if colors.dark {
            Color32::from_rgb(0x55, 0x55, 0x55)
        } else {
            Color32::from_rgb(0xcc, 0xcc, 0xcc)
        };
        let area = egui::Area::new(Id::unique("packager-color-popup"))
            .order(egui::Order::Foreground)
            .fixed_pos(pos)
            .constrain(true)
            .show(ctx, |ui| {
                Frame::new()
                    .fill(if colors.dark {
                        Color32::from_rgb(0x2d, 0x2d, 0x2d)
                    } else {
                        Color32::WHITE
                    })
                    .stroke(Stroke::new(1.0, border))
                    .corner_radius(6)
                    .inner_margin(Margin::same(10))
                    .shadow(shadow)
                    .show(ui, |ui| {
                        ui.spacing_mut().item_spacing = Vec2::ZERO;
                        ui.set_width(popup_w);
                        let left = ui.cursor().left();
                        let top = ui.cursor().top();
                        // Saturation/value square.
                        let sv_rect = Rect::from_min_size(pos2(left, top), vec2(popup_w, 120.0));
                        let mut mesh = egui::Mesh::default();
                        let steps = 8;
                        for iy in 0..=steps {
                            for ix in 0..=steps {
                                let s = ix as f32 / steps as f32;
                                let v = 1.0 - iy as f32 / steps as f32;
                                let rgb = hsv_to_rgb(popup.h, s, v);
                                let color = Color32::from_rgb(rgb[0], rgb[1], rgb[2]);
                                let px =
                                    sv_rect.left() + sv_rect.width() * ix as f32 / steps as f32;
                                let py =
                                    sv_rect.top() + sv_rect.height() * iy as f32 / steps as f32;
                                mesh.colored_vertex(pos2(px, py), color);
                            }
                        }
                        let row = steps + 1;
                        for iy in 0..steps {
                            for ix in 0..steps {
                                let i0 = (iy * row + ix) as u32;
                                let i1 = i0 + 1;
                                let i2 = i0 + row as u32;
                                let i3 = i2 + 1;
                                mesh.add_triangle(i0, i1, i2);
                                mesh.add_triangle(i2, i1, i3);
                            }
                        }
                        ui.painter().add(egui::Shape::mesh(mesh));
                        let sv_resp = ui
                            .interact(
                                sv_rect,
                                ui.make_persistent_id("packager-color-sv"),
                                Sense::click_and_drag(),
                            )
                            .on_hover_cursor(CursorIcon::Crosshair);
                        if sv_resp.clicked() || sv_resp.dragged() {
                            if let Some(pointer) = ui.ctx().pointer_interact_pos() {
                                popup.s = ((pointer.x - sv_rect.left()) / sv_rect.width())
                                    .clamp(0.0, 1.0);
                                popup.v = (1.0 - (pointer.y - sv_rect.top()) / sv_rect.height())
                                    .clamp(0.0, 1.0);
                                changed = true;
                            }
                        }
                        let marker = pos2(
                            sv_rect.left() + popup.s * sv_rect.width(),
                            sv_rect.top() + (1.0 - popup.v) * sv_rect.height(),
                        );
                        ui.painter()
                            .circle_stroke(marker, 5.0, Stroke::new(1.5, Color32::WHITE));
                        ui.painter()
                            .circle_stroke(marker, 6.5, Stroke::new(1.0, Color32::BLACK));
                        ui.painter().rect_stroke(
                            sv_rect,
                            0.0,
                            Stroke::new(1.0, border),
                            StrokeKind::Inside,
                        );
                        let _ = ui.allocate_space(vec2(popup_w, 120.0));
                        ui.add_space(8.0);

                        // Hue slider.
                        let hue_rect = Rect::from_min_size(
                            pos2(ui.cursor().left(), ui.cursor().top()),
                            vec2(popup_w, 14.0),
                        );
                        let strips = 36;
                        for i in 0..strips {
                            let x0 = hue_rect.left() + hue_rect.width() * i as f32 / strips as f32;
                            let x1 =
                                hue_rect.left() + hue_rect.width() * (i + 1) as f32 / strips as f32;
                            let rgb =
                                hsv_to_rgb((i as f32 + 0.5) / strips as f32 * 360.0, 1.0, 1.0);
                            ui.painter().rect_filled(
                                Rect::from_min_max(
                                    pos2(x0, hue_rect.top()),
                                    pos2(x1 + 0.5, hue_rect.bottom()),
                                ),
                                0.0,
                                Color32::from_rgb(rgb[0], rgb[1], rgb[2]),
                            );
                        }
                        if let Some(value) =
                            rw_theme::a11y::take_slider_value(&format!("{}.hue", popup.id))
                        {
                            popup.h = (value as f32).clamp(0.0, 360.0);
                            changed = true;
                        }
                        let hue_resp = ui
                            .interact(
                                hue_rect,
                                ui.make_persistent_id("packager-color-hue"),
                                Sense::click_and_drag(),
                            )
                            .on_hover_cursor(CursorIcon::PointingHand);
                        if hue_resp.clicked() || hue_resp.dragged() {
                            if let Some(pointer) = ui.ctx().pointer_interact_pos() {
                                popup.h = ((pointer.x - hue_rect.left()) / hue_rect.width())
                                    .clamp(0.0, 1.0)
                                    * 360.0;
                                changed = true;
                            }
                        }
                        let hx = hue_rect.left() + (popup.h / 360.0) * hue_rect.width();
                        ui.painter().rect_stroke(
                            Rect::from_center_size(
                                pos2(hx, hue_rect.center().y),
                                vec2(6.0, hue_rect.height() + 2.0),
                            ),
                            2.0,
                            Stroke::new(2.0, Color32::WHITE),
                            StrokeKind::Inside,
                        );
                        ui.painter().rect_stroke(
                            Rect::from_center_size(
                                pos2(hx, hue_rect.center().y),
                                vec2(7.0, hue_rect.height() + 3.0),
                            ),
                            2.0,
                            Stroke::new(1.0, Color32::BLACK),
                            StrokeKind::Outside,
                        );
                        if rw_theme::a11y::enabled() {
                            rw_theme::a11y::slider(
                                ui.ctx(),
                                &format!("{}.hue", popup.id),
                                "Hue",
                                hue_rect,
                                0.0,
                                360.0,
                                popup.h as f64,
                                1.0,
                                false,
                            );
                        }
                        ui.allocate_space(vec2(popup_w, 14.0));
                        ui.add_space(8.0);

                        // Hex field.
                        let current_hex =
                            controls::hex_color(hsv_to_rgb(popup.h, popup.s, popup.v));
                        if changed {
                            popup.hex_draft = current_hex.clone();
                        }
                        let hex_label_style = TextStyle::gui(12.0);
                        text::paint(
                            ui.painter(),
                            pos2(ui.cursor().left(), ui.cursor().top() + 4.0),
                            "Hex",
                            hex_label_style,
                            colors.text,
                        );
                        ui.add_space(20.0);
                        let hex_rect = Rect::from_min_size(
                            pos2(ui.cursor().left(), ui.cursor().top()),
                            vec2(110.0, INPUT_HEIGHT),
                        );
                        let hex_resp = controls::draw_box_input(
                            ui,
                            hex_rect,
                            colors,
                            &mut popup.hex_draft,
                            "#rrggbb",
                            false,
                            ui.make_persistent_id(("packager-color-hex", &popup.id)),
                            &format!("{}.hex", popup.id),
                            "Hex",
                            BoxKind::Text,
                        );
                        let preview_rect = Rect::from_min_size(
                            pos2(hex_rect.right() + 8.0, hex_rect.top()),
                            vec2(40.0, INPUT_HEIGHT),
                        );
                        let rgb_now = hsv_to_rgb(popup.h, popup.s, popup.v);
                        ui.painter().rect(
                            preview_rect,
                            2.0,
                            Color32::from_rgb(rgb_now[0], rgb_now[1], rgb_now[2]),
                            Stroke::new(1.0, border),
                            StrokeKind::Inside,
                        );
                        if hex_resp.changed()
                            && let Some(rgb) = controls::parse_hex_color(&popup.hex_draft)
                        {
                            let (h, s, v) = rgb_to_hsv(rgb);
                            popup.h = h;
                            popup.s = s;
                            popup.v = v;
                            changed = true;
                        }
                        if changed {
                            let hex = controls::hex_color(hsv_to_rgb(popup.h, popup.s, popup.v));
                            popup.hex_draft = hex.clone();
                            changed_hex = Some(hex);
                        }
                        ui.allocate_space(vec2(popup_w, INPUT_HEIGHT));
                    });
            });
        let popup_rect = area.response.rect;
        let (any_click, pointer, escape) = ctx.input(|input| {
            (
                input.pointer.any_click(),
                input.pointer.interact_pos(),
                input.key_pressed(egui::Key::Escape),
            )
        });
        let mut close = escape;
        if any_click
            && let Some(pos) = pointer
            && !popup_rect.contains(pos)
            && !popup.anchor.contains(pos)
        {
            close = true;
        }
        if let Some(hex) = changed_hex {
            self.apply_color_target(&popup.target, &hex);
        }
        if !close {
            self.open_color = Some(popup);
        }
    }

    // ----------------------------------------------------------- error modal

    fn show_modal(&mut self, ctx: &egui::Context, colors: &Colors) {
        let Some(message) = self.modal_error.clone() else {
            return;
        };
        let title = self.tr("p4.error");
        rw_theme::a11y::begin_modal(&title);
        widgets::paint_modal_backdrop(ctx);
        let mut close = false;
        let mut report = false;
        let error_text = i18n::tr(&self.locale, "p4.errorMessage", &[("{error}", &message)]);
        let close_label = self.tr("p4.close");
        let report_label = self.tr("p4.reportBug");
        // Section.svelte:28-32: at most 400px wide, 8px from the edges of a narrow screen.
        let content_w = (ctx.content_rect().width() - 48.0).clamp(100.0, 400.0);
        egui::Area::new(Id::unique("packager-error-modal"))
            .order(egui::Order::Foreground)
            .anchor(Align2::CENTER_CENTER, Vec2::ZERO)
            .show(ctx, |ui| {
                let bg = colors.card;
                let shadow = colors.shadow;
                Frame::new()
                    .fill(bg)
                    .corner_radius(CornerRadius::same(5))
                    .inner_margin(Margin::same(16))
                    .shadow(shadow)
                    .show(ui, |ui| {
                        ui.with_layout(Layout::top_down(egui::Align::Min), |ui| {
                            ui.set_width(content_w);
                            ui.spacing_mut().item_spacing = Vec2::ZERO;
                            let mut flow = Flow::new(ui, content_w);
                            let heading_rect =
                                widgets::heading(&mut flow, &title, 2, colors.text, 12.0, 12.0);
                            if rw_theme::a11y::enabled() {
                                rw_theme::a11y::heading(
                                    flow.ui.ctx(),
                                    "packager.error.heading",
                                    &title,
                                    2,
                                    heading_rect,
                                );
                            }
                            let message_rect = widgets::paragraph(
                                &mut flow,
                                &error_text,
                                colors.text,
                                MARGIN_COLLAPSE,
                                false,
                            );
                            if rw_theme::a11y::enabled() {
                                rw_theme::a11y::alert(
                                    flow.ui.ctx(),
                                    "packager.error.message",
                                    &error_text,
                                    message_rect,
                                );
                            }
                            let button_layout = text::layout(
                                flow.ui.ctx(),
                                &close_label,
                                TextStyle::gui(14.0).bold(),
                                Overflow::Visible,
                            );
                            let button_w = button_layout.size.x + 32.0;
                            let button_h = (button_layout.size.y + 16.0).max(32.0);
                            let report_layout = text::layout(
                                flow.ui.ctx(),
                                &report_label,
                                colors.normal(),
                                Overflow::Visible,
                            );
                            let line_h = report_layout.size.y.max(button_h);
                            let (row, _) = flow.alloc(
                                MARGIN_COLLAPSE,
                                MARGIN_COLLAPSE,
                                line_h,
                                Sense::hover(),
                            );
                            let close_rect = Rect::from_min_size(row.min, vec2(button_w, button_h));
                            let close_id = flow.ui.make_persistent_id("packager-error-close");
                            let resp = widgets::button(
                                flow.ui,
                                close_rect,
                                close_id,
                                &close_label,
                                ACCENT_INTRO,
                                colors,
                            );
                            if rw_theme::a11y::enabled() {
                                rw_theme::a11y::button(
                                    flow.ui.ctx(),
                                    "packager.error.close",
                                    &close_label,
                                    close_rect,
                                );
                            }
                            if resp.clicked() {
                                close = true;
                            }
                            let space_w = text::measure_width(flow.ui.ctx(), " ", colors.normal());
                            let report_rect = Rect::from_min_size(
                                pos2(
                                    close_rect.right() + space_w,
                                    row.center().y - report_layout.size.y / 2.0,
                                ),
                                report_layout.size,
                            );
                            let report_resp = flow
                                .ui
                                .interact(
                                    report_rect,
                                    flow.ui.make_persistent_id("packager-error-report"),
                                    Sense::click(),
                                )
                                .on_hover_cursor(CursorIcon::PointingHand);
                            let color = if report_resp.is_pointer_button_down_on() {
                                colors.active_link
                            } else {
                                colors.link
                            };
                            report_layout.paint(flow.ui.painter(), report_rect.min, color);
                            flow.ui.painter().line_segment(
                                [
                                    pos2(report_rect.left(), report_rect.bottom() - 1.5),
                                    pos2(report_rect.right(), report_rect.bottom() - 1.5),
                                ],
                                Stroke::new(1.0, color),
                            );
                            if rw_theme::a11y::enabled() {
                                rw_theme::a11y::link(
                                    flow.ui.ctx(),
                                    "packager.error.report",
                                    &report_label,
                                    FEEDBACK_GITHUB,
                                    report_rect,
                                );
                            }
                            if report_resp.clicked() {
                                report = true;
                            }
                            flow.finish();
                        });
                    });
            });
        if close {
            self.modal_error = None;
        }
        if report {
            bridge::open_url(FEEDBACK_GITHUB);
        }
    }

    // -------------------------------------------------------------- shared

    fn numeric_draft(&mut self, key: &str, value: f64) -> String {
        self.drafts
            .entry(format!("num:{key}"))
            .or_insert_with(|| format_number(value))
            .clone()
    }

    fn finish_numeric_draft(&mut self, key: &str, value: String) {
        self.drafts.insert(format!("num:{key}"), value);
    }

    #[allow(clippy::too_many_arguments)]
    fn image_input_row(
        &mut self,
        flow: &mut Flow<'_>,
        slot_name: &'static str,
        previews: &[Option<(f32, f32)>],
        label: &str,
        margin_top: f32,
        margin_bottom: f32,
        colors: &Colors,
    ) {
        let label_layout = if label.is_empty() {
            None
        } else {
            Some(text::layout(
                flow.ui.ctx(),
                label,
                colors.normal(),
                Overflow::Visible,
            ))
        };
        let label_h = label_layout.as_ref().map_or(0.0, |layout| layout.size.y);
        let box_w = flow.width;
        let slot = self.images.get(slot_name);
        let is_set = slot.is_set();
        let name = slot.name.clone().unwrap_or_default();
        let natural = slot.size();
        let max_preview_h = if is_set {
            previews
                .iter()
                .map(|size| match size {
                    Some((_, h)) => *h,
                    None => natural.y.min(256.0),
                })
                .fold(0.0_f32, f32::max)
        } else {
            0.0
        };
        let box_h = if is_set {
            (max_preview_h + 12.0).max(90.0)
        } else {
            90.0
        };
        // The DropArea is a block element: a label text node sits on the line above it, and
        // the dashed box spans the full width of the `.option` (PackagerOptions.svelte:468-486).
        let row_h = label_h + box_h;
        let (rect, _) = flow.alloc(margin_top, margin_bottom, row_h, Sense::hover());
        let ui = &mut *flow.ui;
        if let Some(label_layout) = &label_layout {
            label_layout.paint(ui.painter(), rect.min, colors.text);
        }
        let container =
            Rect::from_min_size(pos2(rect.left(), rect.top() + label_h), vec2(box_w, box_h));
        let base_color = if colors.dark {
            Color32::from_rgb(0xaa, 0xaa, 0xaa)
        } else {
            Color32::from_rgb(0x55, 0x55, 0x55)
        };
        let active_color = if colors.dark {
            Color32::from_rgb(0xb2, 0xc3, 0xe4)
        } else {
            Color32::from_rgb(0x4f, 0x7b, 0xd3)
        };
        let dragging = self.drag_over;
        let outline_color = if dragging { active_color } else { base_color };
        let path = rounded_rect_path(container.shrink(1.5), 18.5);
        let dashes = egui::Shape::dashed_line(&path, Stroke::new(3.0, outline_color), 7.0, 4.0);
        ui.painter().extend(dashes);

        let container_id = ui.make_persistent_id(("packager-image", slot_name));
        let container_resp = ui
            .interact(container, container_id, Sense::click())
            .on_hover_cursor(CursorIcon::PointingHand);

        let mut clear_clicked = false;
        let mut clear_rect: Option<Rect> = None;
        if is_set {
            let row_cy = container.center().y;
            let gap = 12.0;
            let selected_text = i18n::tr(&self.locale, "fileInput.selected", &[("{file}", &name)]);
            let text_layout =
                text::layout(ui.ctx(), &selected_text, colors.normal(), Overflow::Visible);
            let clear_label = self.tr("fileInput.clear");
            let clear_size = native_button_size(ui, &clear_label, colors);
            let preview_heights = slot.texture.as_ref();
            let _ = preview_heights;
            let preview_width_at = |index: usize| -> f32 {
                match previews.get(index) {
                    Some(Some((w, _))) => *w,
                    _ => natural.x.min(256.0),
                }
            };
            let mut previews_w = 0.0;
            if slot.texture.is_some() {
                for index in 0..previews.len() {
                    previews_w += preview_width_at(index);
                }
                previews_w += previews.len().saturating_sub(1) as f32 * gap;
            }
            let gap_before_text = if slot.texture.is_some() { gap } else { 0.0 };
            let total_w = previews_w + gap_before_text + text_layout.size.x + gap + clear_size.x;
            let mut x = container.center().x - total_w / 2.0;
            if let Some(texture) = &slot.texture {
                for (index, preview) in previews.iter().enumerate() {
                    let (w, h) = match preview {
                        Some((w, h)) => (*w, *h),
                        None => (natural.x.min(256.0), natural.y.min(256.0)),
                    };
                    let img_rect = Rect::from_center_size(pos2(x + w / 2.0, row_cy), vec2(w, h));
                    ui.painter().image(
                        texture.id(),
                        img_rect,
                        Rect::from_min_max(pos2(0.0, 0.0), pos2(1.0, 1.0)),
                        Color32::WHITE,
                    );
                    x += w;
                    if index + 1 < previews.len() {
                        x += gap;
                    }
                }
            }
            x += gap_before_text;
            text_layout.paint(
                ui.painter(),
                pos2(x, row_cy - text_layout.size.y / 2.0),
                colors.text,
            );
            x += text_layout.size.x + gap;
            let c_rect = Rect::from_min_size(pos2(x, row_cy - clear_size.y / 2.0), clear_size);
            clear_rect = Some(c_rect);
            let clear_id = ui.make_persistent_id(("packager-image-clear", slot_name));
            clear_clicked = native_button(ui, c_rect, clear_id, &clear_label, colors, false);
        } else {
            let placeholder = self.tr("fileInput.select");
            let style = TextStyle::gui(24.0); // 1.5em placeholder (ImageInput.svelte:72-74)
            let layout = text::layout(
                ui.ctx(),
                &placeholder,
                style,
                Overflow::Ellipsis((container.width() - 16.0).max(1.0)),
            );
            layout.paint(
                ui.painter(),
                pos2(
                    container.center().x - layout.size.x / 2.0,
                    container.center().y - layout.size.y / 2.0,
                ),
                if dragging { active_color } else { base_color },
            );
        }
        if rw_theme::a11y::enabled() {
            let name_text = if is_set {
                i18n::tr(&self.locale, "fileInput.selected", &[("{file}", &name)])
            } else {
                self.tr("fileInput.select")
            };
            rw_theme::a11y::button(
                ui.ctx(),
                &format!("packager.image.{slot_name}"),
                &name_text,
                container,
            );
            if let Some(c_rect) = clear_rect {
                let clear_label = self.tr("fileInput.clear");
                rw_theme::a11y::button(
                    ui.ctx(),
                    &format!("packager.image.{slot_name}.clear"),
                    &clear_label,
                    c_rect,
                );
            }
        }
        if clear_clicked {
            *self.images.get_mut(slot_name) = ImageSlot::default();
            bridge::clear_image(slot_name);
            self.mark_options_changed();
        } else if container_resp.clicked() {
            bridge::pick_image(slot_name);
        }
    }

    fn plain_link_row(
        &mut self,
        flow: &mut Flow<'_>,
        label: &str,
        href: &str,
        id: &str,
        margin_top: f32,
        margin_bottom: f32,
        colors: &Colors,
    ) {
        let style = colors.normal();
        let layout = text::layout(flow.ui.ctx(), label, style, Overflow::Visible);
        let (rect, _) = flow.alloc(margin_top, margin_bottom, layout.size.y, Sense::hover());
        let link_rect = Rect::from_min_size(rect.min, layout.size);
        let resp = flow
            .ui
            .interact(
                link_rect,
                flow.ui.make_persistent_id(("plain-link", id)),
                Sense::click(),
            )
            .on_hover_cursor(CursorIcon::PointingHand);
        let color = if resp.is_pointer_button_down_on() {
            colors.active_link
        } else {
            colors.link
        };
        layout.paint(flow.ui.painter(), link_rect.min, color);
        flow.ui.painter().line_segment(
            [
                pos2(link_rect.left(), link_rect.bottom() - 1.5),
                pos2(link_rect.right(), link_rect.bottom() - 1.5),
            ],
            Stroke::new(1.0, color),
        );
        if rw_theme::a11y::enabled() {
            rw_theme::a11y::link(flow.ui.ctx(), id, label, href, link_rect);
        }
        if resp.clicked() {
            bridge::open_url(href);
        }
    }
}

// ------------------------------------------------------------------ helpers

fn apply_style(ctx: &egui::Context, dark: bool) {
    ctx.set_theme(if dark {
        egui::Theme::Dark
    } else {
        egui::Theme::Light
    });
    let fg = if dark {
        Color32::from_rgb(0xee, 0xee, 0xee)
    } else {
        Color32::BLACK
    };
    let mut visuals = if dark {
        egui::Visuals::dark()
    } else {
        egui::Visuals::light()
    };
    visuals.text_cursor.stroke = Stroke::new(1.0, fg);
    visuals.selection.bg_fill = if dark {
        Color32::from_rgba_unmultiplied(0x3f, 0x63, 0x8b, 204)
    } else {
        Color32::from_rgba_unmultiplied(0x80, 0xbc, 0xff, 153)
    };
    visuals.selection.stroke = Stroke::new(1.0, fg);
    ctx.global_style_mut(|style| {
        style.visuals = visuals;
        style.animation_time = 0.0;
        style.spacing.item_spacing = Vec2::ZERO;
    });
}

fn learn_more(slug: &str) -> String {
    format!("https://docs.turbowarp.org/{slug}")
}

fn parse_number(text: &str, min: Option<f64>, max: Option<f64>) -> Option<f64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let value = trimmed.parse::<f64>().ok()?;
    if !value.is_finite() {
        return None;
    }
    if let Some(min) = min
        && value < min
    {
        return None;
    }
    if let Some(max) = max
        && value > max
    {
        return None;
    }
    Some(value)
}

fn format_number(value: f64) -> String {
    if value.is_infinite() {
        return "Infinity".into();
    }
    JsNumber(value).to_string()
}

fn set_cursor_end(ctx: &egui::Context, id: Id, value: &str) {
    let mut state = egui::TextEdit::load_state(ctx, id).unwrap_or_default();
    let chars = value.chars().count();
    state
        .cursor
        .set_char_range(Some(egui::text::CCursorRange::one(
            egui::text::CCursor::new(chars),
        )));
    egui::TextEdit::store_state(ctx, id, state);
}

fn select_all_text(ctx: &egui::Context, id: Id, value: &str) {
    let mut state = egui::TextEdit::load_state(ctx, id).unwrap_or_default();
    let chars = value.chars().count();
    state
        .cursor
        .set_char_range(Some(egui::text::CCursorRange::two(
            egui::text::CCursor::new(0),
            egui::text::CCursor::new(chars),
        )));
    egui::TextEdit::store_state(ctx, id, state);
}

fn rounded_rect_path(rect: Rect, radius: f32) -> Vec<egui::Pos2> {
    let r = radius
        .min(rect.width() / 2.0)
        .min(rect.height() / 2.0)
        .max(0.0);
    let mut points = Vec::new();
    let corners = [
        (
            pos2(rect.left() + r, rect.top() + r),
            std::f32::consts::PI,
            1.5 * std::f32::consts::PI,
        ),
        (
            pos2(rect.right() - r, rect.top() + r),
            1.5 * std::f32::consts::PI,
            2.0 * std::f32::consts::PI,
        ),
        (
            pos2(rect.right() - r, rect.bottom() - r),
            0.0,
            0.5 * std::f32::consts::PI,
        ),
        (
            pos2(rect.left() + r, rect.bottom() - r),
            0.5 * std::f32::consts::PI,
            std::f32::consts::PI,
        ),
    ];
    for (center, start, end) in corners {
        let steps = 6;
        for i in 0..=steps {
            let t = start + (end - start) * i as f32 / steps as f32;
            points.push(pos2(center.x + r * t.cos(), center.y + r * t.sin()));
        }
    }
    let first = points[0];
    points.push(first);
    points
}

fn decode_png_texture(ctx: &egui::Context, name: &str, base64_png: &str) -> Option<TextureHandle> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64_png)
        .ok()?;
    let picture = image::load_from_memory(&bytes).ok()?.to_rgba8();
    let size = [picture.width() as usize, picture.height() as usize];
    let image = egui::ColorImage::from_rgba_unmultiplied(size, picture.as_raw());
    Some(ctx.load_texture(name, image, TextureOptions::LINEAR))
}

fn rgb_to_hsv(rgb: [u8; 3]) -> (f32, f32, f32) {
    let r = rgb[0] as f32 / 255.0;
    let g = rgb[1] as f32 / 255.0;
    let b = rgb[2] as f32 / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let delta = max - min;
    let mut h = if delta == 0.0 {
        0.0
    } else if max == r {
        60.0 * (((g - b) / delta) % 6.0)
    } else if max == g {
        60.0 * ((b - r) / delta + 2.0)
    } else {
        60.0 * ((r - g) / delta + 4.0)
    };
    if h < 0.0 {
        h += 360.0;
    }
    let s = if max == 0.0 { 0.0 } else { delta / max };
    (h, s, max)
}

fn hsv_to_rgb(h: f32, s: f32, v: f32) -> [u8; 3] {
    let h = h.rem_euclid(360.0);
    let s = s.clamp(0.0, 1.0);
    let v = v.clamp(0.0, 1.0);
    let c = v * s;
    let x = c * (1.0 - (((h / 60.0) % 2.0) - 1.0).abs());
    let m = v - c;
    let (r, g, b) = if h < 60.0 {
        (c, x, 0.0)
    } else if h < 120.0 {
        (x, c, 0.0)
    } else if h < 180.0 {
        (0.0, c, x)
    } else if h < 240.0 {
        (0.0, x, c)
    } else if h < 300.0 {
        (x, 0.0, c)
    } else {
        (c, 0.0, x)
    };
    [
        ((r + m) * 255.0).round().clamp(0.0, 255.0) as u8,
        ((g + m) * 255.0).round().clamp(0.0, 255.0) as u8,
        ((b + m) * 255.0).round().clamp(0.0, 255.0) as u8,
    ]
}

#[allow(clippy::too_many_arguments)]
fn target_radio(
    flow: &mut Flow<'_>,
    current: &mut String,
    id: &str,
    label: &str,
    value: &str,
    group: &str,
    margin_top: f32,
    margin_bottom: f32,
    colors: &Colors,
) -> bool {
    let checked = current == value;
    if controls::choice_row(
        flow,
        margin_top,
        margin_bottom,
        id,
        label,
        label,
        checked,
        Some(group),
        None,
        colors,
    ) {
        *current = value.to_owned();
        true
    } else {
        false
    }
}

// --------------------------------------------------------------- card frames

fn card(
    ui: &mut Ui,
    colors: &Colors,
    accent: Option<Color32>,
    reset: Option<(&str, &str)>,
    add: impl FnOnce(&mut Ui, f32),
) -> bool {
    let avail = ui.available_width();
    // Section.svelte:20-31: max-width 625px of content, 1em padding -> 657px border box.
    let outer = avail.min(657.0);
    let content_w = (outer - 32.0).max(0.0);
    let offset = ((avail - outer) / 2.0).max(0.0);
    let mut reset_clicked = false;
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing = Vec2::ZERO;
        if offset > 0.0 {
            ui.add_space(offset);
        }
        let bg = colors.card;
        let shadow = colors.shadow;
        let response = Frame::new()
            .fill(bg)
            .corner_radius(CornerRadius::same(5))
            .inner_margin(Margin::same(16))
            .shadow(shadow)
            .show(ui, |ui| {
                ui.with_layout(Layout::top_down(egui::Align::Min), |ui| {
                    ui.set_width(content_w);
                    ui.set_min_width(content_w);
                    ui.set_max_width(content_w);
                    ui.spacing_mut().item_spacing = Vec2::ZERO;
                    if accent.is_some() {
                        ui.add_space(6.0);
                    }
                    add(ui, content_w);
                });
            });
        let rect = response.response.rect;
        if let Some(color) = accent {
            // `.card` border-top is 6px inside the rounded outline.
            ui.painter().rect_filled(
                Rect::from_min_size(rect.min, vec2(rect.width(), 6.0)),
                CornerRadius {
                    nw: 5,
                    ne: 5,
                    sw: 0,
                    se: 0,
                },
                color,
            );
        }
        if let Some((key, label)) = reset {
            let btn_rect = Rect::from_min_size(
                pos2(
                    rect.right() - 16.0 - 26.0,
                    rect.top() + if accent.is_some() { 6.0 } else { 0.0 } + 16.0,
                ),
                vec2(26.0, 26.0),
            );
            let resp = widgets::reset_button(
                ui,
                btn_rect,
                ui.make_persistent_id(("packager-reset", key)),
                colors,
            );
            if rw_theme::a11y::enabled() {
                rw_theme::a11y::button(ui.ctx(), &format!("packager.reset.{key}"), label, btn_rect);
            }
            if resp.clicked() {
                reset_clicked = true;
            }
        }
    });
    reset_clicked
}

fn center_card(
    ui: &mut Ui,
    colors: &Colors,
    accent: Option<Color32>,
    add: impl FnOnce(&mut Ui, Rect),
) {
    let avail = ui.available_width();
    let outer = avail.min(657.0);
    let content_w = (outer - 32.0).max(0.0);
    let offset = ((avail - outer) / 2.0).max(0.0);
    ui.horizontal(|ui| {
        ui.spacing_mut().item_spacing = Vec2::ZERO;
        if offset > 0.0 {
            ui.add_space(offset);
        }
        let bg = colors.card;
        let shadow = colors.shadow;
        let response = Frame::new()
            .fill(bg)
            .corner_radius(CornerRadius::same(5))
            .inner_margin(Margin::same(16))
            .shadow(shadow)
            .show(ui, |ui| {
                ui.with_layout(Layout::top_down(egui::Align::Min), |ui| {
                    ui.set_width(content_w);
                    ui.set_min_width(content_w);
                    ui.set_max_width(content_w);
                    ui.spacing_mut().item_spacing = Vec2::ZERO;
                    if accent.is_some() {
                        ui.add_space(6.0);
                    }
                    // Section.svelte `.center { height: 40px; display:flex; justify-content:center;
                    // align-items:center; text-align:center }`.
                    let (rect, _) = ui.allocate_exact_size(vec2(content_w, 40.0), Sense::hover());
                    add(ui, rect);
                });
            });
        let rect = response.response.rect;
        if let Some(color) = accent {
            ui.painter().rect_filled(
                Rect::from_min_size(rect.min, vec2(rect.width(), 6.0)),
                CornerRadius {
                    nw: 5,
                    ne: 5,
                    sw: 0,
                    se: 0,
                },
                color,
            );
        }
    });
}

fn disclosure_summary(
    flow: &mut Flow<'_>,
    id: &str,
    label: &str,
    open: bool,
    margin_top: f32,
    margin_bottom: f32,
    colors: &Colors,
) -> bool {
    let style = colors.normal();
    let layout = text::layout(
        flow.ui.ctx(),
        label,
        style,
        Overflow::Wrap((flow.width - 16.0).max(1.0)),
    );
    let (rect, _) = flow.alloc(
        margin_top,
        margin_bottom,
        layout.size.y.max(18.0),
        Sense::hover(),
    );
    if let Some(first) = layout.lines.first() {
        let cy = rect.top() + first.height / 2.0;
        let cx = rect.left() + 5.0;
        let color = colors.text;
        let tri = if open {
            vec![
                pos2(cx - 4.0, cy - 3.0),
                pos2(cx + 4.0, cy - 3.0),
                pos2(cx, cy + 3.0),
            ]
        } else {
            vec![
                pos2(cx - 3.0, cy - 4.5),
                pos2(cx + 3.0, cy),
                pos2(cx - 3.0, cy + 4.5),
            ]
        };
        flow.ui
            .painter()
            .add(egui::Shape::convex_polygon(tri, color, Stroke::NONE));
    }
    layout.paint(
        flow.ui.painter(),
        pos2(rect.left() + 16.0, rect.top()),
        colors.text,
    );
    let response = flow
        .ui
        .interact(
            rect,
            flow.ui.make_persistent_id(("details", id)),
            Sense::click(),
        )
        .on_hover_cursor(CursorIcon::PointingHand);
    if rw_theme::a11y::enabled() {
        rw_theme::a11y::disclosure(flow.ui.ctx(), id, label, rect, open);
    }
    response.clicked()
}

fn native_button_size(ui: &Ui, label: &str, _colors: &Colors) -> Vec2 {
    let layout = text::layout(ui.ctx(), label, TextStyle::gui(13.333), Overflow::Visible);
    vec2(layout.size.x + 14.0, (layout.size.y + 4.0).max(21.0))
}

fn native_button(
    ui: &mut Ui,
    rect: Rect,
    id: Id,
    label: &str,
    colors: &Colors,
    disabled: bool,
) -> bool {
    if disabled {
        if rw_theme::a11y::enabled() {
            // Accessible node is registered by the caller when it needs a specific id.
        }
        let fill = if colors.dark {
            Color32::from_rgb(0x2f, 0x2f, 0x2f)
        } else {
            Color32::from_rgb(0xf5, 0xf5, 0xf5)
        };
        let border = if colors.dark {
            Color32::from_rgb(0x55, 0x55, 0x55)
        } else {
            Color32::from_rgb(0xb8, 0xb8, 0xb8)
        };
        ui.painter().rect(
            rect,
            2.0,
            fill,
            Stroke::new(1.0, border),
            StrokeKind::Inside,
        );
        let layout = text::layout(ui.ctx(), label, TextStyle::gui(13.333), Overflow::Visible);
        layout.paint(
            ui.painter(),
            pos2(
                rect.center().x - layout.size.x / 2.0,
                rect.center().y - layout.size.y / 2.0,
            ),
            if colors.dark {
                Color32::from_gray(0x77)
            } else {
                Color32::from_gray(0x9a)
            },
        );
        return false;
    }
    let response = ui
        .interact(rect, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let fill = if colors.dark {
        if response.is_pointer_button_down_on() {
            Color32::from_rgb(0x2a, 0x2a, 0x2a)
        } else if response.hovered() {
            Color32::from_rgb(0x3a, 0x3a, 0x3a)
        } else {
            Color32::from_rgb(0x33, 0x33, 0x33)
        }
    } else if response.is_pointer_button_down_on() {
        Color32::from_rgb(0xd8, 0xd8, 0xd8)
    } else if response.hovered() {
        Color32::from_rgb(0xeb, 0xeb, 0xeb)
    } else {
        Color32::from_rgb(0xef, 0xef, 0xef)
    };
    let border = if colors.dark {
        Color32::from_rgb(0x88, 0x88, 0x88)
    } else {
        Color32::from_rgb(0x76, 0x76, 0x76)
    };
    ui.painter().rect(
        rect,
        2.0,
        fill,
        Stroke::new(1.0, border),
        StrokeKind::Inside,
    );
    let layout = text::layout(ui.ctx(), label, TextStyle::gui(13.333), Overflow::Visible);
    layout.paint(
        ui.painter(),
        pos2(
            rect.center().x - layout.size.x / 2.0,
            rect.center().y - layout.size.y / 2.0,
        ),
        colors.input_fg,
    );
    response.clicked()
}

/// Blink's `<input type="file">`: a small "Choose File" button with the file name to its right.
fn native_file_input(
    ui: &mut Ui,
    rect: Rect,
    colors: &Colors,
    selected_name: Option<&str>,
    a11y_id: &str,
) -> bool {
    let choose = "Choose File";
    let choose_layout = text::layout(ui.ctx(), choose, TextStyle::gui(13.333), Overflow::Visible);
    let button_w = choose_layout.size.x + 14.0;
    let button_rect = Rect::from_min_size(rect.min, vec2(button_w, rect.height()));
    let clicked = native_button(
        ui,
        button_rect,
        ui.make_persistent_id(("file-input-button", a11y_id)),
        choose,
        colors,
        false,
    );
    let name = selected_name.unwrap_or("No file chosen");
    let name_layout = text::layout(
        ui.ctx(),
        name,
        TextStyle::gui(13.333),
        Overflow::Ellipsis((rect.width() - button_w - 6.0).max(1.0)),
    );
    name_layout.paint(
        ui.painter(),
        pos2(
            button_rect.right() + 6.0,
            rect.center().y - name_layout.size.y / 2.0,
        ),
        colors.text,
    );
    let total = Rect::from_min_max(rect.min, pos2(rect.right(), rect.bottom()));
    let resp = ui.interact(
        total,
        ui.make_persistent_id(("file-input", a11y_id)),
        Sense::click(),
    );
    if rw_theme::a11y::enabled() {
        rw_theme::a11y::button(ui.ctx(), a11y_id, choose, total);
    }
    clicked || resp.clicked()
}
