//! Interface state, localization (Japanese / English), stage letterboxing, monitors, "ask and wait" text field,
//! hit testing, and `Overlay` generation.
//!
//! `Overlay` is only rebuilt when something visible changes, keeping idle frames completely free.

use crate::overlay::{Align, Color, Draw, Icon, IconKind, Overlay, Rect, Text};
use crate::prefs::{Prefs, RATES, SWITCHES, Switch, VOLUMES, typed_rate};
use crate::session::{AskPrompt, MonitorMode, MonitorSnapshot, TwConfig};

/// Default Scratch stage dimensions in stage units.
pub const DEFAULT_STAGE_W: f64 = 480.0;
pub const DEFAULT_STAGE_H: f64 = 360.0;
/// Height of the slim toolbar above the stage, in window logical points.
pub const BAR_HEIGHT: f32 = 36.0;
/// Top-edge hover zone in fullscreen that reveals the toolbar.
pub const FULLSCREEN_REVEAL_TOP: f32 = 8.0;

const BG_COLOR: Color = Color::hex(0x14161B);
const BAR_BG: Color = Color::rgb(28, 32, 40);
const BAR_BG_FULLSCREEN: Color = Color::rgba(28, 32, 40, 232);
const BAR_BORDER: Color = Color::rgb(44, 50, 64);
const BTN_HOVER: Color = Color::rgba(255, 255, 255, 26);
const BTN_ACTIVE: Color = Color::rgba(255, 255, 255, 42);
const TEXT_LIGHT: Color = Color::hex(0xEDF1F7);
const TEXT_MUTED: Color = Color::hex(0x9BA4B5);
const ACCENT_BLUE: Color = Color::hex(0x2563EB);
const ACCENT_BLUE_HOVER: Color = Color::hex(0x3B82F6);
const GREEN_FLAG: Color = Color::hex(0x3BC45D);
const STOP_RED: Color = Color::hex(0xE65555);
const ERROR_BG: Color = Color::rgba(44, 24, 28, 245);
const ERROR_BORDER: Color = Color::hex(0xB91C1C);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Language {
    Ja,
    En,
}

impl Language {
    /// Detects Japanese vs English from the operating system's language settings.
    pub fn detect() -> Self {
        for var in ["LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"] {
            if let Ok(val) = std::env::var(var) {
                if !val.trim().is_empty() {
                    return Self::from_tag(&val);
                }
            }
        }
        #[cfg(target_os = "macos")]
        {
            if let Some(tag) = macos_preferred_language() {
                return Self::from_tag(&tag);
            }
        }
        #[cfg(windows)]
        {
            if windows_is_japanese() {
                return Self::Ja;
            }
        }
        Self::En
    }

    pub fn from_tag(tag: &str) -> Self {
        let lower = tag.trim().to_ascii_lowercase();
        if lower == "ja"
            || lower.starts_with("ja_")
            || lower.starts_with("ja-")
            || lower.starts_with("jp")
        {
            Self::Ja
        } else {
            Self::En
        }
    }

    pub fn strings(self) -> &'static Strings {
        match self {
            Self::Ja => &JA,
            Self::En => &EN,
        }
    }
}

#[cfg(target_os = "macos")]
fn macos_preferred_language() -> Option<String> {
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::AnyClass;
    use objc2_foundation::{NSArray, NSString};

    let cls = AnyClass::get(c"NSLocale")?;
    // SAFETY: `+[NSLocale preferredLanguages]` returns an `NSArray<NSString *> *`.
    let langs: Retained<NSArray<NSString>> = unsafe { msg_send![cls, preferredLanguages] };
    if langs.count() > 0 {
        Some(langs.objectAtIndex(0).to_string())
    } else {
        None
    }
}

#[cfg(windows)]
fn windows_is_japanese() -> bool {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetUserDefaultUILanguage() -> u16;
    }
    // Primary language ID 0x11 is LANG_JAPANESE.
    // SAFETY: pure query with no arguments.
    unsafe { (GetUserDefaultUILanguage() & 0x03FF) == 0x0011 }
}

pub struct Strings {
    pub app_title: &'static str,
    pub choose_file: &'static str,
    pub open_button: &'static str,
    pub dialog_title: &'static str,
    pub filter_sb3: &'static str,
    pub loading: &'static str,
    pub drop_hint: &'static str,
    pub ask_placeholder: &'static str,
    pub list_empty: &'static str,
    pub list_length_prefix: &'static str,
    pub paused_badge: &'static str,
    pub turbo_badge: &'static str,
    pub own_rate: &'static str,
    pub custom_rate: &'static str,
    pub volume: &'static str,
    /// In the order of `SWITCHES`.
    pub switches: [&'static str; SWITCHES.len()],
    pub rate_hint: &'static str,
    pub err_scratch1: &'static str,
    pub err_scratch2: &'static str,
    pub err_sprite: &'static str,
    pub err_empty: &'static str,
    pub err_damaged: &'static str,
    pub err_no_project: &'static str,
}

static JA: Strings = Strings {
    app_title: "FastWarp Native Player",
    choose_file: "sb3ファイルを選んでください",
    open_button: "ファイルを開く",
    dialog_title: "プロジェクトを開く",
    filter_sb3: "Scratchプロジェクト (.sb3)",
    loading: "読み込み中...",
    drop_hint: "ドロップして開く",
    ask_placeholder: "入力してください",
    list_empty: "(空)",
    list_length_prefix: "長さ",
    paused_badge: "一時停止",
    turbo_badge: "ターボ",
    own_rate: "作品の設定",
    custom_rate: "カスタムFPS（1〜250）",
    volume: "音量",
    switches: [
        "高画質ペン（拡大しても線がきれい）",
        "ターボモード",
        "クローン数を無制限にする",
        "スプライトを画面の外まで動かせる",
        "その他の制限を解除（大きさなど）",
        "リストの20万件制限を解除",
    ],
    rate_hint: "FPSを変えると、動きまで速くなる作品もあります",
    err_scratch1: "Scratch 1.4のプロジェクトは開けません。Scratch 3.0 (.sb3) を選んでください。",
    err_scratch2: "Scratch 2.0のプロジェクトは開けません。Scratch 3.0 (.sb3) を選んでください。",
    err_sprite: "スプライトファイルは開けません。プロジェクト (.sb3) を選んでください。",
    err_empty: "ファイルが空です。",
    err_damaged: "ファイルが壊れているか、Scratch 3.0のプロジェクトではありません。",
    err_no_project: "project.jsonが見つかりません。Scratch 3.0の.sb3ファイルを選んでください。",
};

static EN: Strings = Strings {
    app_title: "FastWarp Native Player",
    choose_file: "Choose an .sb3 file",
    open_button: "Open file",
    dialog_title: "Open project",
    filter_sb3: "Scratch Project (.sb3)",
    loading: "Loading...",
    drop_hint: "Drop to open",
    ask_placeholder: "Type your answer",
    list_empty: "(empty)",
    list_length_prefix: "length",
    paused_badge: "Paused",
    turbo_badge: "Turbo",
    own_rate: "Project",
    custom_rate: "Custom FPS (1 to 250)",
    volume: "Volume",
    switches: [
        "High quality pen (sharp when enlarged)",
        "Turbo mode",
        "Unlimited clones",
        "Let sprites leave the stage",
        "Remove other limits (size and more)",
        "Remove the 200,000 item list limit",
    ],
    rate_hint: "Some projects also move faster at another FPS",
    err_scratch1: "This is a Scratch 1.4 project. Only Scratch 3.0 (.sb3) files can be opened.",
    err_scratch2: "This is a Scratch 2.0 project. Only Scratch 3.0 (.sb3) files can be opened.",
    err_sprite: "This is a sprite file, not a project. Please choose an .sb3 project.",
    err_empty: "The file is empty.",
    err_damaged: "The file is damaged or not a valid Scratch 3.0 project.",
    err_no_project: "This file has no project.json, so it is not a Scratch 3.0 project.",
};

/// Translates common `sb3.rs` loader messages into the UI language while keeping unknown errors readable.
pub fn localize_error(lang: Language, raw: &str) -> String {
    let s = lang.strings();
    if raw.contains("Scratch 1.4") {
        s.err_scratch1.to_owned()
    } else if raw.contains("Scratch 2.0") {
        s.err_scratch2.to_owned()
    } else if raw.contains("sprite, not a project") {
        s.err_sprite.to_owned()
    } else if raw.contains("file is empty") {
        s.err_empty.to_owned()
    } else if raw.contains("no project.json") {
        s.err_no_project.to_owned()
    } else if raw.contains("damaged")
        || raw.contains("not a Scratch project")
        || raw.contains("no readable list of contents")
    {
        s.err_damaged.to_owned()
    } else {
        raw.to_owned()
    }
}

/// Letterboxed stage geometry in window logical points.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StageLayout {
    pub win_w: f32,
    pub win_h: f32,
    pub stage_w: f64,
    pub stage_h: f64,
    pub bar_visible: bool,
    pub stage_x: f32,
    pub stage_y: f32,
    pub stage_rect_w: f32,
    pub stage_rect_h: f32,
    pub scale: f32,
}

impl StageLayout {
    pub fn compute(
        win_w: f32,
        win_h: f32,
        stage_w: f64,
        stage_h: f64,
        fullscreen: bool,
        bar_revealed: bool,
    ) -> Self {
        let win_w = win_w.max(1.0);
        let win_h = win_h.max(1.0);
        let sw = if stage_w > 0.0 {
            stage_w
        } else {
            DEFAULT_STAGE_W
        };
        let sh = if stage_h > 0.0 {
            stage_h
        } else {
            DEFAULT_STAGE_H
        };
        let bar_visible = !fullscreen || bar_revealed;
        let avail_y = if fullscreen { 0.0 } else { BAR_HEIGHT };
        let avail_h = (win_h - avail_y).max(1.0);
        let scale = (win_w / sw as f32).min(avail_h / sh as f32).max(0.01);
        let stage_rect_w = sw as f32 * scale;
        let stage_rect_h = sh as f32 * scale;
        let stage_x = (win_w - stage_rect_w) * 0.5;
        let stage_y = avail_y + (avail_h - stage_rect_h) * 0.5;
        Self {
            win_w,
            win_h,
            stage_w: sw,
            stage_h: sh,
            bar_visible,
            stage_x,
            stage_y,
            stage_rect_w,
            stage_rect_h,
            scale,
        }
    }

    pub fn stage_rect(&self) -> [f32; 4] {
        [
            self.stage_x,
            self.stage_y,
            self.stage_rect_w,
            self.stage_rect_h,
        ]
    }

    pub fn contains_stage(&self, x: f32, y: f32) -> bool {
        x >= self.stage_x
            && x <= self.stage_x + self.stage_rect_w
            && y >= self.stage_y
            && y <= self.stage_y + self.stage_rect_h
    }

    /// Converts window logical points to Scratch stage coordinates (origin center, +y up).
    pub fn window_to_stage(&self, wx: f32, wy: f32) -> (f64, f64) {
        let u = (wx as f64 - self.stage_x as f64) / self.stage_rect_w as f64;
        let v = (wy as f64 - self.stage_y as f64) / self.stage_rect_h as f64;
        ((u - 0.5) * self.stage_w, (0.5 - v) * self.stage_h)
    }

    /// Converts Scratch stage coordinates to window logical points.
    pub fn stage_to_window(&self, sx: f64, sy: f64) -> (f32, f32) {
        let u = sx / self.stage_w + 0.5;
        let v = 0.5 - sy / self.stage_h;
        (
            self.stage_x + (u as f32) * self.stage_rect_w,
            self.stage_y + (v as f32) * self.stage_rect_h,
        )
    }
}

/// Real text field state for "ask and wait" with UTF-8 cursor navigation and IME preedit/commit support.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AskField {
    pub text: String,
    /// Byte offset in `text` (always on a UTF-8 char boundary).
    pub cursor: usize,
    pub preedit: String,
    pub preedit_cursor: Option<(usize, usize)>,
}

impl AskField {
    pub fn clear(&mut self) {
        self.text.clear();
        self.cursor = 0;
        self.preedit.clear();
        self.preedit_cursor = None;
    }

    pub fn is_composing(&self) -> bool {
        !self.preedit.is_empty()
    }

    pub fn set_preedit(&mut self, text: String, cursor: Option<(usize, usize)>) {
        self.preedit = text;
        self.preedit_cursor = cursor;
    }

    pub fn commit(&mut self, s: &str) {
        self.preedit.clear();
        self.preedit_cursor = None;
        self.insert(s);
    }

    pub fn insert(&mut self, s: &str) {
        let clean: String = s.chars().filter(|c| !c.is_control()).collect();
        if clean.is_empty() {
            return;
        }
        let pos = self.cursor.min(self.text.len());
        self.text.insert_str(pos, &clean);
        self.cursor = pos + clean.len();
    }

    pub fn backspace(&mut self) -> bool {
        if !self.preedit.is_empty() || self.cursor == 0 {
            return false;
        }
        let prev = prev_char_boundary(&self.text, self.cursor);
        self.text.drain(prev..self.cursor);
        self.cursor = prev;
        true
    }

    pub fn delete(&mut self) -> bool {
        if !self.preedit.is_empty() || self.cursor >= self.text.len() {
            return false;
        }
        let next = next_char_boundary(&self.text, self.cursor);
        self.text.drain(self.cursor..next);
        true
    }

    pub fn move_left(&mut self) -> bool {
        if !self.preedit.is_empty() || self.cursor == 0 {
            return false;
        }
        self.cursor = prev_char_boundary(&self.text, self.cursor);
        true
    }

    pub fn move_right(&mut self) -> bool {
        if !self.preedit.is_empty() || self.cursor >= self.text.len() {
            return false;
        }
        self.cursor = next_char_boundary(&self.text, self.cursor);
        true
    }

    pub fn move_home(&mut self) -> bool {
        if !self.preedit.is_empty() || self.cursor == 0 {
            return false;
        }
        self.cursor = 0;
        true
    }

    pub fn move_end(&mut self) -> bool {
        if !self.preedit.is_empty() || self.cursor == self.text.len() {
            return false;
        }
        self.cursor = self.text.len();
        true
    }

    /// Commits any in-progress preedit and returns the submitted answer, clearing the field.
    pub fn take_submit(&mut self) -> String {
        if !self.preedit.is_empty() {
            let p = std::mem::take(&mut self.preedit);
            self.preedit_cursor = None;
            self.insert(&p);
        }
        self.cursor = 0;
        std::mem::take(&mut self.text)
    }

    /// Combined display string (`before + preedit + after`), byte index of caret, and optional preedit byte span.
    pub fn display(&self) -> (String, usize, Option<(usize, usize)>) {
        let pos = self.cursor.min(self.text.len());
        let mut out = String::with_capacity(self.text.len() + self.preedit.len());
        out.push_str(&self.text[..pos]);
        let preedit_span = if self.preedit.is_empty() {
            None
        } else {
            let start = out.len();
            out.push_str(&self.preedit);
            Some((start, out.len()))
        };
        let caret = match (preedit_span, self.preedit_cursor) {
            (Some((start, _)), Some((_, end))) => (start + end).min(out.len()),
            (Some((_, end)), None) => end,
            (None, _) => pos,
        };
        out.push_str(&self.text[pos..]);
        (out, caret, preedit_span)
    }
}

fn prev_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    if idx == 0 {
        return 0;
    }
    idx -= 1;
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn next_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    if idx >= s.len() {
        return s.len();
    }
    idx += 1;
    while idx < s.len() && !s.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

/// Interactive hit targets in the overlay.
#[derive(Clone, Debug, PartialEq)]
pub enum Hit {
    Flag,
    Pause,
    Stop,
    Sound,
    Fullscreen,
    /// Opens and closes the options.
    Options,
    /// The options themselves, between the things to click.
    OptionsPanel,
    PickRate(Option<f64>),
    /// The field for a frame rate of one's own.
    RateField,
    PickVolume(f64),
    Flip(Switch),
    OpenButton,
    AskInput,
    AskSubmit,
    MonitorSlider {
        id: String,
        track_x: f32,
        track_w: f32,
        min: f64,
        max: f64,
        discrete: bool,
    },
    MonitorList {
        id: String,
        visible_rows: usize,
    },
    Toolbar,
    Stage,
    Background,
}

impl Hit {
    /// Converts a window X coordinate along a slider track into its clamped (and optionally rounded) variable value.
    pub fn slider_value(
        track_x: f32,
        track_w: f32,
        min: f64,
        max: f64,
        discrete: bool,
        x: f32,
    ) -> f64 {
        let t = ((x - track_x) / track_w.max(1.0)).clamp(0.0, 1.0) as f64;
        let v = min + t * (max - min);
        if discrete {
            v.round().clamp(min, max)
        } else {
            (v * 100.0).round() / 100.0
        }
    }
}

#[derive(Clone, Debug)]
struct HitRegion {
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    hit: Hit,
}

impl HitRegion {
    fn contains(&self, px: f32, py: f32) -> bool {
        px >= self.x && px <= self.x + self.w && py >= self.y && py <= self.y + self.h
    }
}

/// Active screen phase shown by the player shell.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Screen {
    Welcome,
    Loading(String),
    Running,
    Error(String),
}

/// Complete UI state that produces an `Overlay` only when dirty.
pub struct Ui {
    pub lang: Language,
    pub screen: Screen,
    pub project_name: String,
    pub paused: bool,
    pub muted: bool,
    pub prefs: Prefs,
    /// The settings of the project itself.
    pub own: TwConfig,
    pub options_open: bool,
    /// What has been typed into the field for the frame rate while it takes keys.
    pub rate_field: Option<AskField>,
    pub fullscreen: bool,
    pub bar_revealed: bool,
    pub file_hovered: bool,
    pub dialog_open: bool,
    pub ask: Option<AskPrompt>,
    pub ask_field: AskField,
    pub monitors: Vec<MonitorSnapshot>,
    pub notice: Option<String>,
    pub layout: StageLayout,
    pub overlay: Overlay,
    hovered: Option<Hit>,
    hits: Vec<HitRegion>,
    ask_input_box: Option<[f32; 4]>,
    dirty: bool,
}

impl Ui {
    pub fn new(lang: Language, win_w: f32, win_h: f32) -> Self {
        let layout =
            StageLayout::compute(win_w, win_h, DEFAULT_STAGE_W, DEFAULT_STAGE_H, false, false);
        let mut ui = Self {
            lang,
            screen: Screen::Welcome,
            project_name: String::new(),
            paused: false,
            muted: false,
            prefs: Prefs::default(),
            own: TwConfig::default(),
            options_open: false,
            rate_field: None,
            fullscreen: false,
            bar_revealed: false,
            file_hovered: false,
            dialog_open: false,
            ask: None,
            ask_field: AskField::default(),
            monitors: Vec::new(),
            notice: None,
            layout,
            overlay: Overlay::default(),
            hovered: None,
            hits: Vec::new(),
            ask_input_box: None,
            dirty: true,
        };
        ui.rebuild_if_dirty();
        ui
    }

    pub fn mark_dirty(&mut self) {
        self.dirty = true;
    }

    pub fn set_window_size(&mut self, win_w: f32, win_h: f32) {
        let next = StageLayout::compute(
            win_w,
            win_h,
            self.layout.stage_w,
            self.layout.stage_h,
            self.fullscreen,
            self.bar_revealed,
        );
        if next != self.layout {
            self.layout = next;
            self.dirty = true;
        }
    }

    pub fn set_stage_size(&mut self, stage_w: f64, stage_h: f64) {
        let next = StageLayout::compute(
            self.layout.win_w,
            self.layout.win_h,
            stage_w,
            stage_h,
            self.fullscreen,
            self.bar_revealed,
        );
        if next != self.layout {
            self.layout = next;
            self.dirty = true;
        }
    }

    pub fn set_fullscreen(&mut self, fullscreen: bool) {
        if self.fullscreen != fullscreen {
            self.fullscreen = fullscreen;
            if !fullscreen {
                self.bar_revealed = false;
            }
            self.layout = StageLayout::compute(
                self.layout.win_w,
                self.layout.win_h,
                self.layout.stage_w,
                self.layout.stage_h,
                self.fullscreen,
                self.bar_revealed,
            );
            self.dirty = true;
        }
    }

    /// Updates fullscreen top-bar auto-reveal and button hover highlight. Returns true if the overlay changed.
    pub fn on_pointer_move(&mut self, x: f32, y: f32) -> bool {
        if self.fullscreen {
            let reveal = if self.options_open {
                true
            } else if self.bar_revealed {
                y <= BAR_HEIGHT + 8.0
            } else {
                y <= FULLSCREEN_REVEAL_TOP
            };
            if reveal != self.bar_revealed {
                self.bar_revealed = reveal;
                self.layout = StageLayout::compute(
                    self.layout.win_w,
                    self.layout.win_h,
                    self.layout.stage_w,
                    self.layout.stage_h,
                    self.fullscreen,
                    self.bar_revealed,
                );
                self.dirty = true;
                self.rebuild_if_dirty();
            }
        }
        let next_hover = match self.hit_test(x, y) {
            h @ (Hit::Flag
            | Hit::Pause
            | Hit::Stop
            | Hit::Sound
            | Hit::Fullscreen
            | Hit::Options
            | Hit::PickRate(_)
            | Hit::PickVolume(_)
            | Hit::Flip(_)
            | Hit::OpenButton
            | Hit::AskSubmit) => Some(h),
            _ => None,
        };
        if next_hover != self.hovered {
            self.hovered = next_hover;
            self.dirty = true;
        }
        self.dirty
    }

    pub fn set_loading(&mut self, name: String) {
        self.project_name = name.clone();
        self.screen = Screen::Loading(name);
        self.ask = None;
        self.ask_field.clear();
        self.monitors.clear();
        self.notice = None;
        self.paused = false;
        self.dirty = true;
    }

    pub fn set_loaded(&mut self, name: String, own: TwConfig) {
        self.project_name = name;
        self.screen = Screen::Running;
        self.paused = false;
        self.notice = None;
        self.set_stage_size(own.width, own.height);
        self.own = own;
        self.dirty = true;
    }

    pub fn set_error(&mut self, raw: String) {
        self.screen = Screen::Error(localize_error(self.lang, &raw));
        self.ask = None;
        self.ask_field.clear();
        self.monitors.clear();
        self.paused = false;
        self.dirty = true;
    }

    pub fn set_ask(&mut self, ask: Option<AskPrompt>) {
        if self.ask != ask {
            let became_active =
                ask.is_some() && self.ask.as_ref().map(|a| a.id) != ask.as_ref().map(|a| a.id);
            self.ask = ask;
            if became_active || self.ask.is_none() {
                self.ask_field.clear();
            }
            self.dirty = true;
        }
    }

    pub fn set_monitors(&mut self, monitors: Vec<MonitorSnapshot>) {
        if self.monitors != monitors {
            self.monitors = monitors;
            self.dirty = true;
        }
    }

    pub fn set_paused(&mut self, paused: bool) {
        if self.paused != paused {
            self.paused = paused;
            self.dirty = true;
        }
    }

    pub fn set_muted(&mut self, muted: bool) {
        if self.muted != muted {
            self.muted = muted;
            self.dirty = true;
        }
    }

    pub fn set_file_hovered(&mut self, hovered: bool) {
        if self.file_hovered != hovered {
            self.file_hovered = hovered;
            self.dirty = true;
        }
    }

    pub fn set_notice(&mut self, notice: Option<String>) {
        if self.notice != notice {
            self.notice = notice;
            self.dirty = true;
        }
    }

    pub fn set_prefs(&mut self, prefs: Prefs) {
        if self.prefs != prefs {
            self.prefs = prefs;
            self.dirty = true;
        }
    }

    pub fn open_options(&mut self, open: bool) {
        if self.options_open != open {
            self.options_open = open;
            self.rate_field = None;
            self.dirty = true;
        }
    }

    /// The frame rate picked is none of those offered.
    fn custom_rate(&self) -> Option<f64> {
        self.prefs.fps.filter(|_| !RATES.contains(&self.prefs.fps))
    }

    pub fn edit_rate(&mut self) {
        if self.rate_field.is_none() {
            let mut field = AskField::default();
            if let Some(rate) = self.custom_rate() {
                field.insert(&rate.to_string());
            }
            self.rate_field = Some(field);
            self.dirty = true;
        }
    }

    /// Ends the typing and returns the frame rate typed, if it is one.
    pub fn take_rate(&mut self) -> Option<f64> {
        let field = self.rate_field.take()?;
        self.dirty = true;
        typed_rate(&field.text)
    }

    pub fn hit_test(&self, x: f32, y: f32) -> Hit {
        for region in self.hits.iter().rev() {
            if region.contains(x, y) {
                return region.hit.clone();
            }
        }
        if self.layout.contains_stage(x, y) {
            Hit::Stage
        } else {
            Hit::Background
        }
    }

    /// Approximate IME candidate-window anchor rectangle in window logical points.
    pub fn ime_cursor_area(&self) -> Option<[f32; 4]> {
        let [x, y, w, h] = self.ask_input_box?;
        let (display, caret_byte, _) = self.ask_field.display();
        let caret_chars = display[..caret_byte.min(display.len())].chars().count() as f32;
        let cx = (x + 10.0 + caret_chars * 8.0).min(x + w - 8.0);
        Some([cx, y, 2.0, h])
    }

    /// Rebuilds `self.overlay` and hit regions only if dirty. Returns true when rebuilt.
    pub fn rebuild_if_dirty(&mut self) -> bool {
        if !self.dirty {
            return false;
        }
        self.dirty = false;
        self.overlay.revision += 1;
        self.overlay.width = self.layout.win_w;
        self.overlay.height = self.layout.win_h;
        self.overlay.stage = self.layout.stage_rect();
        self.overlay.background = BG_COLOR;
        self.overlay.items.clear();
        self.hits.clear();
        self.ask_input_box = None;

        // The painter draws the stage itself; when nothing plays, the background covers it.
        if self.screen == Screen::Running {
            self.build_monitors();
            self.build_notice();
            self.build_ask_box();
        } else {
            let (w, h) = (self.overlay.width, self.overlay.height);
            self.overlay.items.push(Draw::Rect(Rect {
                x: 0.0,
                y: 0.0,
                w,
                h,
                radius: 0.0,
                fill: BG_COLOR,
                stroke: None,
            }));
            self.build_center_card();
        }

        if self.file_hovered {
            self.build_drop_overlay();
        }

        if self.layout.bar_visible {
            self.build_toolbar();
        }
        if self.options_open {
            self.build_options();
        }
        true
    }

    fn build_toolbar(&mut self) {
        let w = self.layout.win_w;
        let bg = if self.fullscreen {
            BAR_BG_FULLSCREEN
        } else {
            BAR_BG
        };
        self.overlay.items.push(Draw::Rect(Rect {
            x: 0.0,
            y: 0.0,
            w,
            h: BAR_HEIGHT,
            radius: 0.0,
            fill: bg,
            stroke: None,
        }));
        self.overlay.items.push(Draw::Rect(Rect {
            x: 0.0,
            y: BAR_HEIGHT - 1.0,
            w,
            h: 1.0,
            radius: 0.0,
            fill: BAR_BORDER,
            stroke: None,
        }));
        self.hits.push(HitRegion {
            x: 0.0,
            y: 0.0,
            w,
            h: BAR_HEIGHT,
            hit: Hit::Toolbar,
        });

        let btn_size = 28.0;
        let btn_y = (BAR_HEIGHT - btn_size) * 0.5;
        let gap = 4.0;
        let left_buttons = [
            (8.0, Hit::Flag, IconKind::GreenFlag, GREEN_FLAG, false),
            (
                8.0 + (btn_size + gap),
                Hit::Pause,
                if self.paused {
                    IconKind::Play
                } else {
                    IconKind::Pause
                },
                TEXT_LIGHT,
                self.paused,
            ),
            (
                8.0 + (btn_size + gap) * 2.0,
                Hit::Stop,
                IconKind::Stop,
                STOP_RED,
                false,
            ),
        ];
        for (bx, hit, icon, color, active) in left_buttons {
            self.push_bar_button(bx, btn_y, btn_size, hit, icon, color, active);
        }

        let right_fs_x = (w - 8.0 - btn_size).max(120.0);
        let right_sound_x = (right_fs_x - gap - btn_size).max(88.0);
        self.push_bar_button(
            right_sound_x,
            btn_y,
            btn_size,
            Hit::Sound,
            if self.muted {
                IconKind::SoundOff
            } else {
                IconKind::SoundOn
            },
            if self.muted { TEXT_MUTED } else { TEXT_LIGHT },
            self.muted,
        );
        self.push_bar_button(
            right_fs_x,
            btn_y,
            btn_size,
            Hit::Fullscreen,
            if self.fullscreen {
                IconKind::FullscreenExit
            } else {
                IconKind::FullscreenEnter
            },
            TEXT_LIGHT,
            self.fullscreen,
        );

        let right_options_x = (right_sound_x - gap - btn_size).max(104.0);
        self.push_bar_button(
            right_options_x,
            btn_y,
            btn_size,
            Hit::Options,
            IconKind::Options,
            TEXT_LIGHT,
            self.options_open,
        );

        // Project name (and status badge) centered in the remaining space.
        let title_x = 8.0 + (btn_size + gap) * 3.0 + 8.0;
        let title_w = (right_options_x - title_x - 8.0).max(0.0);
        if title_w > 24.0 {
            let s = self.lang.strings();
            let mut title = if self.project_name.is_empty() {
                s.app_title.to_owned()
            } else {
                self.project_name.clone()
            };
            if self.paused {
                title.push_str("  [");
                title.push_str(s.paused_badge);
                title.push(']');
            } else if self.prefs.is_on(&self.own, Switch::Turbo) && self.screen == Screen::Running {
                title.push_str("  [");
                title.push_str(s.turbo_badge);
                title.push(']');
            }
            self.overlay.items.push(Draw::Text(Text {
                x: title_x,
                y: 0.0,
                w: title_w,
                h: BAR_HEIGHT,
                text: title,
                size: 13.0,
                color: TEXT_LIGHT,
                align: Align::Left,
                bold: false,
                clip: Some([title_x, 0.0, title_w, BAR_HEIGHT]),
            }));
        }
    }

    fn push_bar_button(
        &mut self,
        x: f32,
        y: f32,
        size: f32,
        hit: Hit,
        kind: IconKind,
        color: Color,
        active: bool,
    ) {
        let hovered = self.hovered.as_ref() == Some(&hit);
        if hovered || active {
            self.overlay.items.push(Draw::Rect(Rect {
                x,
                y,
                w: size,
                h: size,
                radius: 6.0,
                fill: if active { BTN_ACTIVE } else { BTN_HOVER },
                stroke: None,
            }));
        }
        let pad = 6.0;
        self.overlay.items.push(Draw::Icon(Icon {
            x: x + pad,
            y: y + pad,
            w: size - pad * 2.0,
            h: size - pad * 2.0,
            kind,
            color,
        }));
        self.hits.push(HitRegion {
            x,
            y,
            w: size,
            h: size,
            hit,
        });
    }

    fn build_options(&mut self) {
        const WIDTH: f32 = 312.0;
        const ROW: f32 = 26.0;
        const EDGE: f32 = 10.0;
        let s = self.lang.strings();
        let x = (self.layout.win_w - WIDTH - 6.0).max(0.0);
        let mut y = BAR_HEIGHT + 4.0;
        let height = ROW * (SWITCHES.len() as f32 + 3.0) + EDGE * 2.0 + 18.0;
        self.overlay.items.push(Draw::Rect(Rect {
            x,
            y,
            w: WIDTH,
            h: height,
            radius: 10.0,
            fill: BAR_BG,
            stroke: Some((BAR_BORDER, 1.0)),
        }));
        self.hits.push(HitRegion {
            x,
            y,
            w: WIDTH,
            h: height,
            hit: Hit::OptionsPanel,
        });
        y += EDGE;
        let rates = RATES.map(|rate| {
            let label = rate.map_or(s.own_rate.to_owned(), |fps| fps.to_string());
            (label, Hit::PickRate(rate), self.prefs.fps == rate)
        });
        self.push_choices(x + EDGE, y, ROW, "FPS", &rates);
        y += ROW;
        self.push_rate_field(x + EDGE, y, WIDTH - EDGE * 2.0, ROW);
        y += ROW;
        let volumes = VOLUMES.map(|volume| {
            let label = format!("{:.0}%", volume * 100.0);
            (label, Hit::PickVolume(volume), self.prefs.volume == volume)
        });
        self.push_choices(x + EDGE, y, ROW, s.volume, &volumes);
        y += ROW;
        for (switch, label) in SWITCHES.into_iter().zip(s.switches) {
            let (hit, on) = (Hit::Flip(switch), self.prefs.is_on(&self.own, switch));
            if self.hovered.as_ref() == Some(&hit) {
                self.overlay.items.push(Draw::Rect(Rect {
                    x: x + 4.0,
                    y,
                    w: WIDTH - 8.0,
                    h: ROW,
                    radius: 5.0,
                    fill: BTN_HOVER,
                    stroke: None,
                }));
            }
            self.overlay.items.push(Draw::Rect(Rect {
                x: x + EDGE,
                y: y + 5.0,
                w: 16.0,
                h: 16.0,
                radius: 4.0,
                fill: if on { ACCENT_BLUE } else { BG_COLOR },
                stroke: Some((if on { ACCENT_BLUE } else { TEXT_MUTED }, 1.0)),
            }));
            if on {
                self.overlay.items.push(Draw::Icon(Icon {
                    x: x + EDGE + 2.0,
                    y: y + 7.0,
                    w: 12.0,
                    h: 12.0,
                    kind: IconKind::Check,
                    color: Color::rgb(255, 255, 255),
                }));
            }
            self.push_label(
                x + EDGE + 24.0,
                y,
                WIDTH - EDGE * 2.0 - 24.0,
                ROW,
                label,
                12.5,
                TEXT_LIGHT,
                Align::Left,
            );
            self.hits.push(HitRegion {
                x,
                y,
                w: WIDTH,
                h: ROW,
                hit,
            });
            y += ROW;
        }
        self.push_label(
            x + EDGE,
            y + 2.0,
            WIDTH - EDGE * 2.0,
            18.0,
            s.rate_hint,
            11.0,
            TEXT_MUTED,
            Align::Left,
        );
    }

    /// A row of which one is picked.
    fn push_choices(
        &mut self,
        x: f32,
        y: f32,
        h: f32,
        label: &str,
        choices: &[(String, Hit, bool)],
    ) {
        const FIRST: f32 = 60.0;
        const ALL: f32 = 244.0;
        self.push_label(x, y, 48.0, h, label, 12.5, TEXT_LIGHT, Align::Left);
        // The first may be a word, the others are numbers.
        let rest = (ALL - FIRST) / (choices.len() as f32 - 1.0) - 1.0;
        let mut left = x + 48.0;
        for (i, (name, hit, picked)) in choices.iter().enumerate() {
            let size = if i == 0 { FIRST } else { rest };
            let hovered = self.hovered.as_ref() == Some(hit);
            self.overlay.items.push(Draw::Rect(Rect {
                x: left,
                y: y + 2.0,
                w: size,
                h: h - 4.0,
                radius: 5.0,
                fill: if *picked {
                    ACCENT_BLUE
                } else if hovered {
                    BTN_ACTIVE
                } else {
                    BTN_HOVER
                },
                stroke: None,
            }));
            self.push_label(left, y, size, h, name, 11.5, TEXT_LIGHT, Align::Center);
            self.hits.push(HitRegion {
                x: left,
                y,
                w: size,
                h,
                hit: hit.clone(),
            });
            left += size + 1.0;
        }
    }

    /// "Custom FPS" and the field to type it into.
    fn push_rate_field(&mut self, x: f32, y: f32, w: f32, h: f32) {
        const FIELD: f32 = 72.0;
        let left = x + w - FIELD;
        let custom = self.custom_rate();
        let text = match &self.rate_field {
            Some(field) => {
                let mut text = field.text.clone();
                text.insert(field.cursor.min(text.len()), '|');
                text
            }
            None => custom.map_or(String::new(), |rate| rate.to_string()),
        };
        let editing = self.rate_field.is_some();
        let hovered = self.hovered.as_ref() == Some(&Hit::RateField);
        self.push_label(
            x,
            y,
            w - FIELD,
            h,
            self.lang.strings().custom_rate,
            12.5,
            TEXT_LIGHT,
            Align::Left,
        );
        self.overlay.items.push(Draw::Rect(Rect {
            x: left,
            y: y + 2.0,
            w: FIELD,
            h: h - 4.0,
            radius: 5.0,
            fill: if editing {
                BG_COLOR
            } else if custom.is_some() {
                ACCENT_BLUE
            } else if hovered {
                BTN_ACTIVE
            } else {
                BG_COLOR
            },
            stroke: Some((if editing { ACCENT_BLUE } else { TEXT_MUTED }, 1.0)),
        }));
        self.push_label(left, y, FIELD, h, &text, 11.5, TEXT_LIGHT, Align::Center);
        self.hits.push(HitRegion {
            x,
            y,
            w,
            h,
            hit: Hit::RateField,
        });
    }

    fn push_label(
        &mut self,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        text: &str,
        size: f32,
        color: Color,
        align: Align,
    ) {
        self.overlay.items.push(Draw::Text(Text {
            x,
            y,
            w,
            h,
            text: text.to_owned(),
            size,
            color,
            align,
            bold: false,
            clip: Some([x, y, w, h]),
        }));
    }

    fn build_center_card(&mut self) {
        let [sx, sy, sw, sh] = self.layout.stage_rect();
        let cx = sx + sw * 0.5;
        let cy = sy + sh * 0.5;
        let s = self.lang.strings();

        match &self.screen {
            Screen::Welcome => {
                let logo = 88.0;
                self.overlay.items.push(Draw::Icon(Icon {
                    x: cx - logo * 0.5,
                    y: cy - 92.0,
                    w: logo,
                    h: logo,
                    kind: IconKind::Logo,
                    color: Color::hex(0x013DFF),
                }));
                self.overlay.items.push(Draw::Text(Text {
                    x: sx + 24.0,
                    y: cy + 12.0,
                    w: (sw - 48.0).max(40.0),
                    h: 28.0,
                    text: s.choose_file.to_owned(),
                    size: 17.0,
                    color: TEXT_LIGHT,
                    align: Align::Center,
                    bold: false,
                    clip: None,
                }));
                self.push_open_button(cx, cy + 56.0, s.open_button);
            }
            Screen::Loading(name) => {
                let logo = 64.0;
                self.overlay.items.push(Draw::Icon(Icon {
                    x: cx - logo * 0.5,
                    y: cy - 82.0,
                    w: logo,
                    h: logo,
                    kind: IconKind::Logo,
                    color: Color::hex(0x013DFF),
                }));
                self.overlay.items.push(Draw::Text(Text {
                    x: sx + 24.0,
                    y: cy - 4.0,
                    w: (sw - 48.0).max(40.0),
                    h: 26.0,
                    text: name.clone(),
                    size: 16.0,
                    color: TEXT_LIGHT,
                    align: Align::Center,
                    bold: true,
                    clip: Some([sx + 24.0, cy - 4.0, (sw - 48.0).max(40.0), 26.0]),
                }));
                self.overlay.items.push(Draw::Text(Text {
                    x: sx + 24.0,
                    y: cy + 26.0,
                    w: (sw - 48.0).max(40.0),
                    h: 22.0,
                    text: s.loading.to_owned(),
                    size: 13.0,
                    color: TEXT_MUTED,
                    align: Align::Center,
                    bold: false,
                    clip: None,
                }));
                let bar_w = 180.0_f32.min(sw * 0.5);
                self.overlay.items.push(Draw::Rect(Rect {
                    x: cx - bar_w * 0.5,
                    y: cy + 56.0,
                    w: bar_w,
                    h: 4.0,
                    radius: 2.0,
                    fill: Color::rgb(42, 48, 60),
                    stroke: None,
                }));
                self.overlay.items.push(Draw::Rect(Rect {
                    x: cx - bar_w * 0.5,
                    y: cy + 56.0,
                    w: bar_w * 0.45,
                    h: 4.0,
                    radius: 2.0,
                    fill: ACCENT_BLUE,
                    stroke: None,
                }));
            }
            Screen::Error(msg) => {
                let card_w = (sw - 64.0).clamp(240.0, 520.0);
                let card_h = 156.0;
                let card_x = cx - card_w * 0.5;
                let card_y = cy - card_h * 0.5;
                self.overlay.items.push(Draw::Rect(Rect {
                    x: card_x,
                    y: card_y,
                    w: card_w,
                    h: card_h,
                    radius: 12.0,
                    fill: ERROR_BG,
                    stroke: Some((ERROR_BORDER, 1.5)),
                }));
                self.overlay.items.push(Draw::Text(Text {
                    x: card_x + 20.0,
                    y: card_y + 20.0,
                    w: card_w - 40.0,
                    h: 64.0,
                    text: msg.clone(),
                    size: 14.0,
                    color: TEXT_LIGHT,
                    align: Align::Center,
                    bold: false,
                    clip: Some([card_x + 16.0, card_y + 16.0, card_w - 32.0, 72.0]),
                }));
                self.push_open_button(cx, card_y + card_h - 48.0, s.open_button);
            }
            Screen::Running => {}
        }
    }

    fn push_open_button(&mut self, cx: f32, y: f32, label: &str) {
        let bw = 168.0;
        let bh = 36.0;
        let bx = cx - bw * 0.5;
        let hovered = self.hovered == Some(Hit::OpenButton);
        self.overlay.items.push(Draw::Rect(Rect {
            x: bx,
            y,
            w: bw,
            h: bh,
            radius: 8.0,
            fill: if hovered {
                ACCENT_BLUE_HOVER
            } else {
                ACCENT_BLUE
            },
            stroke: None,
        }));
        self.overlay.items.push(Draw::Icon(Icon {
            x: bx + 14.0,
            y: y + (bh - 16.0) * 0.5,
            w: 16.0,
            h: 16.0,
            kind: IconKind::OpenFile,
            color: Color::rgb(255, 255, 255),
        }));
        self.overlay.items.push(Draw::Text(Text {
            x: bx + 20.0,
            y,
            w: bw - 24.0,
            h: bh,
            text: label.to_owned(),
            size: 14.0,
            color: Color::rgb(255, 255, 255),
            align: Align::Center,
            bold: true,
            clip: None,
        }));
        self.hits.push(HitRegion {
            x: bx,
            y,
            w: bw,
            h: bh,
            hit: Hit::OpenButton,
        });
    }

    fn build_notice(&mut self) {
        let Some(notice) = &self.notice else { return };
        let [sx, sy, sw, _] = self.layout.stage_rect();
        let w = (sw - 24.0).clamp(160.0, 560.0);
        let h = 28.0;
        let x = sx + (sw - w) * 0.5;
        let y = sy + 8.0;
        self.overlay.items.push(Draw::Rect(Rect {
            x,
            y,
            w,
            h,
            radius: 6.0,
            fill: ERROR_BG,
            stroke: Some((ERROR_BORDER, 1.0)),
        }));
        self.overlay.items.push(Draw::Text(Text {
            x: x + 10.0,
            y,
            w: w - 20.0,
            h,
            text: notice.clone(),
            size: 12.0,
            color: TEXT_LIGHT,
            align: Align::Center,
            bold: false,
            clip: Some([x + 8.0, y, w - 16.0, h]),
        }));
    }

    fn build_drop_overlay(&mut self) {
        let [sx, sy, sw, sh] = self.layout.stage_rect();
        self.overlay.items.push(Draw::Rect(Rect {
            x: sx + 8.0,
            y: sy + 8.0,
            w: (sw - 16.0).max(1.0),
            h: (sh - 16.0).max(1.0),
            radius: 12.0,
            fill: Color::rgba(37, 99, 235, 36),
            stroke: Some((ACCENT_BLUE_HOVER, 2.0)),
        }));
        self.overlay.items.push(Draw::Text(Text {
            x: sx,
            y: sy + sh * 0.5 - 16.0,
            w: sw,
            h: 32.0,
            text: self.lang.strings().drop_hint.to_owned(),
            size: 18.0,
            color: TEXT_LIGHT,
            align: Align::Center,
            bold: true,
            clip: None,
        }));
    }

    fn build_monitors(&mut self) {
        let scale = self.layout.scale;
        let ox = self.layout.stage_x;
        let oy = self.layout.stage_y;
        let strings = self.lang.strings();
        let monitors = self.monitors.clone();

        for m in &monitors {
            if !m.visible {
                continue;
            }
            let x = ox + m.x * scale;
            let y = oy + m.y * scale;
            match m.mode {
                MonitorMode::Normal => {
                    let font = (11.0 * scale).clamp(9.0, 22.0);
                    let pad = 4.0 * scale;
                    let label_w = estimate_text_width(&m.label, font) + pad * 2.0;
                    let val_w = estimate_text_width(&m.value, font).max(30.0 * scale) + pad * 2.0;
                    let h = (20.0 * scale).max(font + 8.0);
                    let w = label_w + val_w + pad * 3.0;
                    self.overlay.items.push(Draw::Rect(Rect {
                        x,
                        y,
                        w,
                        h,
                        radius: 4.0 * scale,
                        fill: Color::rgba(230, 240, 255, 242),
                        stroke: Some((Color::rgba(0, 0, 0, 72), 1.0)),
                    }));
                    self.overlay.items.push(Draw::Text(Text {
                        x: x + pad,
                        y,
                        w: label_w,
                        h,
                        text: m.label.clone(),
                        size: font,
                        color: Color::rgb(34, 34, 34),
                        align: Align::Left,
                        bold: true,
                        clip: Some([x + pad, y, label_w, h]),
                    }));
                    let vx = x + pad * 2.0 + label_w;
                    let vy = y + 2.0 * scale;
                    let vh = (h - 4.0 * scale).max(1.0);
                    self.overlay.items.push(Draw::Rect(Rect {
                        x: vx,
                        y: vy,
                        w: val_w,
                        h: vh,
                        radius: 3.0 * scale,
                        fill: m.color,
                        stroke: None,
                    }));
                    self.overlay.items.push(Draw::Text(Text {
                        x: vx,
                        y: vy,
                        w: val_w,
                        h: vh,
                        text: m.value.clone(),
                        size: font,
                        color: Color::rgb(255, 255, 255),
                        align: Align::Center,
                        bold: true,
                        clip: Some([vx, vy, val_w, vh]),
                    }));
                }
                MonitorMode::Large => {
                    let font = (16.0 * scale).clamp(12.0, 32.0);
                    let pad = 8.0 * scale;
                    let w = estimate_text_width(&m.value, font).max(48.0 * scale) + pad * 2.0;
                    let h = (28.0 * scale).max(font + 10.0);
                    self.overlay.items.push(Draw::Rect(Rect {
                        x,
                        y,
                        w,
                        h,
                        radius: 5.0 * scale,
                        fill: m.color,
                        stroke: Some((Color::rgba(0, 0, 0, 72), 1.0)),
                    }));
                    self.overlay.items.push(Draw::Text(Text {
                        x,
                        y,
                        w,
                        h,
                        text: m.value.clone(),
                        size: font,
                        color: Color::rgb(255, 255, 255),
                        align: Align::Center,
                        bold: true,
                        clip: Some([x, y, w, h]),
                    }));
                }
                MonitorMode::Slider => {
                    let font = (11.0 * scale).clamp(9.0, 22.0);
                    let pad = 4.0 * scale;
                    let label_w = estimate_text_width(&m.label, font) + pad * 2.0;
                    let val_w = estimate_text_width(&m.value, font).max(30.0 * scale) + pad * 2.0;
                    let header_h = (20.0 * scale).max(font + 6.0);
                    let slider_h = 16.0 * scale;
                    let w = (label_w + val_w + pad * 3.0).max(96.0 * scale);
                    let h = header_h + slider_h;
                    self.overlay.items.push(Draw::Rect(Rect {
                        x,
                        y,
                        w,
                        h,
                        radius: 4.0 * scale,
                        fill: Color::rgba(230, 240, 255, 242),
                        stroke: Some((Color::rgba(0, 0, 0, 72), 1.0)),
                    }));
                    self.overlay.items.push(Draw::Text(Text {
                        x: x + pad,
                        y,
                        w: (w - val_w - pad * 3.0).max(1.0),
                        h: header_h,
                        text: m.label.clone(),
                        size: font,
                        color: Color::rgb(34, 34, 34),
                        align: Align::Left,
                        bold: true,
                        clip: Some([x + pad, y, (w - val_w - pad * 3.0).max(1.0), header_h]),
                    }));
                    let vx = x + w - val_w - pad;
                    let vy = y + 2.0 * scale;
                    let vh = (header_h - 4.0 * scale).max(1.0);
                    self.overlay.items.push(Draw::Rect(Rect {
                        x: vx,
                        y: vy,
                        w: val_w,
                        h: vh,
                        radius: 3.0 * scale,
                        fill: m.color,
                        stroke: None,
                    }));
                    self.overlay.items.push(Draw::Text(Text {
                        x: vx,
                        y: vy,
                        w: val_w,
                        h: vh,
                        text: m.value.clone(),
                        size: font,
                        color: Color::rgb(255, 255, 255),
                        align: Align::Center,
                        bold: true,
                        clip: Some([vx, vy, val_w, vh]),
                    }));
                    // Slider track & thumb.
                    let track_x = x + 8.0 * scale;
                    let track_w = (w - 16.0 * scale).max(12.0);
                    let track_y = y + header_h + slider_h * 0.5 - 2.0 * scale;
                    let track_h = 4.0 * scale;
                    let span = (m.slider_max - m.slider_min).abs().max(f64::EPSILON);
                    let cur = m.numeric_value.unwrap_or(m.slider_min);
                    let frac = ((cur - m.slider_min) / span).clamp(0.0, 1.0) as f32;
                    self.overlay.items.push(Draw::Rect(Rect {
                        x: track_x,
                        y: track_y,
                        w: track_w,
                        h: track_h,
                        radius: track_h * 0.5,
                        fill: Color::rgb(186, 198, 214),
                        stroke: None,
                    }));
                    self.overlay.items.push(Draw::Rect(Rect {
                        x: track_x,
                        y: track_y,
                        w: track_w * frac,
                        h: track_h,
                        radius: track_h * 0.5,
                        fill: m.color,
                        stroke: None,
                    }));
                    let knob = 10.0 * scale;
                    self.overlay.items.push(Draw::Rect(Rect {
                        x: track_x + track_w * frac - knob * 0.5,
                        y: track_y + track_h * 0.5 - knob * 0.5,
                        w: knob,
                        h: knob,
                        radius: knob * 0.5,
                        fill: Color::rgb(255, 255, 255),
                        stroke: Some((m.color, 1.5)),
                    }));
                    self.hits.push(HitRegion {
                        x,
                        y: y + header_h,
                        w,
                        h: slider_h,
                        hit: Hit::MonitorSlider {
                            id: m.id.clone(),
                            track_x,
                            track_w,
                            min: m.slider_min,
                            max: m.slider_max,
                            discrete: m.is_discrete,
                        },
                    });
                }
                MonitorMode::List => {
                    let w = (if m.width > 0.0 { m.width } else { 105.0 }) * scale;
                    let h = (if m.height > 0.0 { m.height } else { 200.0 }) * scale;
                    let font = (11.0 * scale).clamp(9.0, 20.0);
                    let header_h = 20.0 * scale;
                    let footer_h = 18.0 * scale;
                    let body_y = y + header_h;
                    let body_h = (h - header_h - footer_h).max(18.0 * scale);
                    let row_h = 18.0 * scale;
                    let visible_rows = (body_h / row_h).floor().max(1.0) as usize;

                    self.overlay.items.push(Draw::Rect(Rect {
                        x,
                        y,
                        w,
                        h,
                        radius: 4.0 * scale,
                        fill: Color::rgba(230, 240, 255, 245),
                        stroke: Some((Color::rgba(0, 0, 0, 76), 1.0)),
                    }));
                    self.overlay.items.push(Draw::Text(Text {
                        x: x + 4.0 * scale,
                        y,
                        w: (w - 8.0 * scale).max(1.0),
                        h: header_h,
                        text: m.label.clone(),
                        size: font,
                        color: Color::rgb(34, 34, 34),
                        align: Align::Center,
                        bold: true,
                        clip: Some([x + 2.0 * scale, y, (w - 4.0 * scale).max(1.0), header_h]),
                    }));

                    if m.list_len == 0 {
                        self.overlay.items.push(Draw::Text(Text {
                            x,
                            y: body_y,
                            w,
                            h: body_h,
                            text: strings.list_empty.to_owned(),
                            size: font,
                            color: Color::rgb(100, 110, 125),
                            align: Align::Center,
                            bold: false,
                            clip: Some([x, body_y, w, body_h]),
                        }));
                    } else {
                        let scrollbar_w = if m.list_len as usize > visible_rows {
                            6.0 * scale
                        } else {
                            0.0
                        };
                        let idx_w = 24.0 * scale;
                        let val_w = (w - idx_w - scrollbar_w - 8.0 * scale).max(12.0);
                        for (i, (num, text)) in m.list_items.iter().take(visible_rows).enumerate() {
                            let ry = body_y + i as f32 * row_h;
                            self.overlay.items.push(Draw::Text(Text {
                                x: x + 2.0 * scale,
                                y: ry,
                                w: idx_w,
                                h: row_h,
                                text: num.to_string(),
                                size: font * 0.9,
                                color: Color::rgb(90, 96, 110),
                                align: Align::Right,
                                bold: false,
                                clip: Some([x + 2.0 * scale, ry, idx_w, row_h]),
                            }));
                            let cell_x = x + idx_w + 5.0 * scale;
                            let cell_y = ry + 1.5 * scale;
                            let cell_h = (row_h - 3.0 * scale).max(1.0);
                            self.overlay.items.push(Draw::Rect(Rect {
                                x: cell_x,
                                y: cell_y,
                                w: val_w,
                                h: cell_h,
                                radius: 2.5 * scale,
                                fill: m.color,
                                stroke: None,
                            }));
                            self.overlay.items.push(Draw::Text(Text {
                                x: cell_x + 4.0 * scale,
                                y: cell_y,
                                w: (val_w - 8.0 * scale).max(1.0),
                                h: cell_h,
                                text: text.clone(),
                                size: font * 0.95,
                                color: Color::rgb(255, 255, 255),
                                align: Align::Left,
                                bold: false,
                                clip: Some([
                                    cell_x + 2.0 * scale,
                                    cell_y,
                                    (val_w - 4.0 * scale).max(1.0),
                                    cell_h,
                                ]),
                            }));
                        }
                        // Scrollbar thumb when list exceeds visible area.
                        if m.list_len as usize > visible_rows {
                            let sb_x = x + w - scrollbar_w - 2.0 * scale;
                            let ratio = (visible_rows as f32 / m.list_len as f32).clamp(0.1, 1.0);
                            let thumb_h = (body_h * ratio).max(12.0 * scale);
                            let max_top = (m.list_len as usize).saturating_sub(1).max(1) as f32;
                            let frac = (m.scroll_top as f32 / max_top).clamp(0.0, 1.0);
                            let thumb_y = body_y + (body_h - thumb_h) * frac;
                            self.overlay.items.push(Draw::Rect(Rect {
                                x: sb_x,
                                y: thumb_y,
                                w: scrollbar_w - 1.0,
                                h: thumb_h,
                                radius: 2.0 * scale,
                                fill: Color::rgba(90, 102, 120, 160),
                                stroke: None,
                            }));
                        }
                    }

                    self.overlay.items.push(Draw::Text(Text {
                        x,
                        y: y + h - footer_h,
                        w,
                        h: footer_h,
                        text: format!("{} {}", strings.list_length_prefix, m.list_len),
                        size: font * 0.9,
                        color: Color::rgb(85, 92, 108),
                        align: Align::Center,
                        bold: false,
                        clip: Some([x, y + h - footer_h, w, footer_h]),
                    }));

                    self.hits.push(HitRegion {
                        x,
                        y,
                        w,
                        h,
                        hit: Hit::MonitorList {
                            id: m.id.clone(),
                            visible_rows,
                        },
                    });
                }
            }
        }
    }

    fn build_ask_box(&mut self) {
        let Some(ask) = &self.ask else { return };
        let [sx, sy, sw, sh] = self.layout.stage_rect();
        let show_question = !ask.said && !ask.question.is_empty();
        let pad = 10.0;
        let q_h = if show_question { 22.0 } else { 0.0 };
        let input_h = 34.0;
        let box_h = pad * 2.0 + q_h + input_h + if show_question { 4.0 } else { 0.0 };
        let box_w = (sw - 20.0).max(140.0);
        let box_x = sx + 10.0;
        let box_y = sy + sh - box_h - 10.0;

        self.overlay.items.push(Draw::Rect(Rect {
            x: box_x,
            y: box_y,
            w: box_w,
            h: box_h,
            radius: 10.0,
            fill: Color::rgba(255, 255, 255, 248),
            stroke: Some((Color::hex(0x4C97FF), 2.0)),
        }));

        if show_question {
            self.overlay.items.push(Draw::Text(Text {
                x: box_x + pad,
                y: box_y + pad,
                w: box_w - pad * 2.0,
                h: q_h,
                text: ask.question.clone(),
                size: 13.0,
                color: Color::rgb(45, 52, 68),
                align: Align::Left,
                bold: true,
                clip: Some([box_x + pad, box_y + pad, box_w - pad * 2.0, q_h]),
            }));
        }

        let input_y = box_y + pad + q_h + if show_question { 4.0 } else { 0.0 };
        let btn_size = input_h;
        let input_w = (box_w - pad * 2.0 - btn_size - 8.0).max(40.0);
        let input_x = box_x + pad;
        self.ask_input_box = Some([input_x, input_y, input_w, input_h]);

        self.overlay.items.push(Draw::Rect(Rect {
            x: input_x,
            y: input_y,
            w: input_w,
            h: input_h,
            radius: 17.0,
            fill: Color::rgb(245, 248, 255),
            stroke: Some((Color::hex(0x94A3B8), 1.2)),
        }));

        let (display, caret_byte, preedit_span) = self.ask_field.display();
        let font = 14.0;
        let text_x = input_x + 12.0;
        let text_w = (input_w - 24.0).max(12.0);
        if display.is_empty() {
            self.overlay.items.push(Draw::Text(Text {
                x: text_x,
                y: input_y,
                w: text_w,
                h: input_h,
                text: self.lang.strings().ask_placeholder.to_owned(),
                size: font,
                color: Color::rgb(148, 163, 184),
                align: Align::Left,
                bold: false,
                clip: Some([text_x, input_y, text_w, input_h]),
            }));
        } else {
            // Subtle underline under active IME preedit range so Japanese composition is clearly visible.
            if let Some((start, end)) = preedit_span {
                let before_w = estimate_text_width(&display[..start], font);
                let pre_w = estimate_text_width(&display[start..end], font).max(8.0);
                self.overlay.items.push(Draw::Rect(Rect {
                    x: (text_x + before_w).min(text_x + text_w - 4.0),
                    y: input_y + input_h - 6.0,
                    w: pre_w.min((text_w - before_w).max(0.0)),
                    h: 2.0,
                    radius: 1.0,
                    fill: Color::hex(0x2563EB),
                    stroke: None,
                }));
            }
            self.overlay.items.push(Draw::Text(Text {
                x: text_x,
                y: input_y,
                w: text_w,
                h: input_h,
                text: display.clone(),
                size: font,
                color: Color::rgb(23, 32, 42),
                align: Align::Left,
                bold: false,
                clip: Some([text_x, input_y, text_w, input_h]),
            }));
        }
        // Caret indicator.
        let caret_offset = estimate_text_width(&display[..caret_byte.min(display.len())], font);
        let caret_x = (text_x + caret_offset).min(text_x + text_w);
        self.overlay.items.push(Draw::Rect(Rect {
            x: caret_x,
            y: input_y + 7.0,
            w: 1.8,
            h: input_h - 14.0,
            radius: 0.9,
            fill: Color::hex(0x2563EB),
            stroke: None,
        }));
        self.hits.push(HitRegion {
            x: input_x,
            y: input_y,
            w: input_w,
            h: input_h,
            hit: Hit::AskInput,
        });

        // Checkmark submit button.
        let btn_x = input_x + input_w + 8.0;
        let hovered = self.hovered == Some(Hit::AskSubmit);
        self.overlay.items.push(Draw::Rect(Rect {
            x: btn_x,
            y: input_y,
            w: btn_size,
            h: btn_size,
            radius: btn_size * 0.5,
            fill: if hovered {
                ACCENT_BLUE_HOVER
            } else {
                Color::hex(0x4C97FF)
            },
            stroke: None,
        }));
        self.overlay.items.push(Draw::Icon(Icon {
            x: btn_x + 8.0,
            y: input_y + 8.0,
            w: btn_size - 16.0,
            h: btn_size - 16.0,
            kind: IconKind::Check,
            color: Color::rgb(255, 255, 255),
        }));
        self.hits.push(HitRegion {
            x: btn_x,
            y: input_y,
            w: btn_size,
            h: btn_size,
            hit: Hit::AskSubmit,
        });
    }
}

/// Width estimate in logical points (accounting for wide CJK glyphs vs Latin characters).
fn estimate_text_width(text: &str, font_size: f32) -> f32 {
    text.chars()
        .map(|c| {
            if c.is_ascii() {
                font_size * 0.58
            } else {
                font_size * 0.98
            }
        })
        .sum()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stage_coordinates_preserve_aspect_and_round_trip() {
        // Default 960x756 window -> exact 960x720 stage below 36 pt toolbar.
        let layout = StageLayout::compute(960.0, 720.0 + BAR_HEIGHT, 480.0, 360.0, false, false);
        assert_eq!(layout.stage_rect(), [0.0, BAR_HEIGHT, 960.0, 720.0]);
        assert_eq!(
            layout.window_to_stage(480.0, BAR_HEIGHT + 360.0),
            (0.0, 0.0)
        );
        assert_eq!(layout.window_to_stage(0.0, BAR_HEIGHT), (-240.0, 180.0));
        assert_eq!(
            layout.window_to_stage(960.0, BAR_HEIGHT + 720.0),
            (240.0, -180.0)
        );
        assert_eq!(layout.stage_to_window(-240.0, 180.0), (0.0, BAR_HEIGHT));

        // Ultra-wide window letterboxes horizontally.
        let wide = StageLayout::compute(1600.0, 600.0 + BAR_HEIGHT, 480.0, 360.0, false, false);
        assert!((wide.stage_rect_w - 800.0).abs() < 1e-3);
        assert!((wide.stage_x - 400.0).abs() < 1e-3);
        assert!(!wide.contains_stage(100.0, 300.0));
        assert!(wide.contains_stage(800.0, 300.0));
        let (sx, sy) = wide.window_to_stage(800.0, BAR_HEIGHT + 300.0);
        assert!(sx.abs() < 1e-6 && sy.abs() < 1e-6);

        // Fullscreen uses the entire height with no top bar offset.
        let fs = StageLayout::compute(1920.0, 1080.0, 640.0, 360.0, true, false);
        assert_eq!(fs.stage_rect(), [0.0, 0.0, 1920.0, 1080.0]);
        assert!(!fs.bar_visible);
    }

    #[test]
    fn options_open_flip_and_show() {
        let mut ui = Ui::new(Language::Ja, 960.0, 720.0 + BAR_HEIGHT);
        assert_eq!(ui.hit_test(876.0, 18.0), Hit::Options);
        let closed = ui.overlay.items.len();
        ui.open_options(true);
        assert!(ui.rebuild_if_dirty() && ui.overlay.items.len() > closed);
        let found = |ui: &Ui, hit: &Hit| {
            ui.hits
                .iter()
                .any(|r| r.hit == *hit && ui.hit_test(r.x + r.w * 0.5, r.y + r.h * 0.5) == *hit)
        };
        for hit in [
            Hit::PickRate(Some(60.0)),
            Hit::PickRate(Some(250.0)),
            Hit::RateField,
            Hit::PickRate(None),
            Hit::PickVolume(0.5),
            Hit::Flip(Switch::SharpPen),
            Hit::Flip(Switch::EndlessLists),
        ] {
            assert!(found(&ui, &hit), "{hit:?}");
        }
        let shows = |ui: &Ui, wanted: &str| {
            let is = |item: &Draw| matches!(item, Draw::Text(text) if text.text == wanted);
            ui.overlay.items.iter().any(is)
        };
        ui.edit_rate();
        ui.rate_field.as_mut().unwrap().insert("144");
        ui.rebuild_if_dirty();
        assert!(shows(&ui, "144|"));
        assert_eq!(ui.take_rate(), Some(144.0));
        assert_eq!(ui.take_rate(), None);
        ui.set_prefs(Prefs {
            fps: Some(144.0),
            ..Prefs::default()
        });
        ui.rebuild_if_dirty();
        assert!(shows(&ui, "144"));
        // The edge of the panel is not the stage.
        assert_eq!(ui.hit_test(944.0, BAR_HEIGHT + 8.0), Hit::OptionsPanel);
        ui.open_options(false);
        ui.rebuild_if_dirty();
        assert_eq!(ui.overlay.items.len(), closed);
    }

    #[test]
    fn overlay_hit_tests_cover_toolbar_welcome_ask_and_monitors() {
        let mut ui = Ui::new(Language::Ja, 960.0, 720.0 + BAR_HEIGHT);
        assert_eq!(ui.hit_test(20.0, 18.0), Hit::Flag);
        assert_eq!(ui.hit_test(52.0, 18.0), Hit::Pause);
        assert_eq!(ui.hit_test(84.0, 18.0), Hit::Stop);
        assert_eq!(ui.hit_test(940.0, 18.0), Hit::Fullscreen);
        assert_eq!(ui.hit_test(908.0, 18.0), Hit::Sound);
        // Welcome "ファイルを開く" button near center.
        let [sx, sy, sw, sh] = ui.layout.stage_rect();
        assert_eq!(
            ui.hit_test(sx + sw * 0.5, sy + sh * 0.5 + 70.0),
            Hit::OpenButton
        );

        // Fullscreen hides toolbar until pointer moves to top edge.
        ui.set_fullscreen(true);
        ui.rebuild_if_dirty();
        assert!(!ui.layout.bar_visible);
        assert_eq!(ui.hit_test(20.0, 18.0), Hit::Stage);
        ui.on_pointer_move(100.0, 3.0);
        ui.rebuild_if_dirty();
        assert!(ui.layout.bar_visible);
        assert_eq!(ui.hit_test(20.0, 18.0), Hit::Flag);
        ui.on_pointer_move(100.0, 120.0);
        ui.rebuild_if_dirty();
        assert!(!ui.layout.bar_visible);

        // Running with a slider monitor and an ask prompt.
        ui.set_fullscreen(false);
        ui.set_loaded("demo".into(), TwConfig::default());
        ui.set_monitors(vec![MonitorSnapshot {
            id: "v1".into(),
            mode: MonitorMode::Slider,
            label: "speed".into(),
            x: 10.0,
            y: 10.0,
            width: 0.0,
            height: 0.0,
            color: Color::hex(0xFF8C1A),
            visible: true,
            value: "50".into(),
            numeric_value: Some(50.0),
            slider_min: 0.0,
            slider_max: 100.0,
            is_discrete: true,
            list_items: vec![],
            list_len: 0,
            scroll_top: 0,
        }]);
        ui.set_ask(Some(AskPrompt {
            id: 1,
            question: "お名前は？".into(),
            said: false,
        }));
        assert!(ui.rebuild_if_dirty());
        // No change -> no rebuild.
        assert!(!ui.rebuild_if_dirty());
        // Check slider hit & value calculation.
        let slider_hit = ui.hit_test(10.0 * 2.0 + 40.0, BAR_HEIGHT + 10.0 * 2.0 + 50.0);
        match slider_hit {
            Hit::MonitorSlider {
                id,
                track_x,
                track_w,
                min,
                max,
                discrete,
            } => {
                assert_eq!(id, "v1");
                assert_eq!(
                    Hit::slider_value(
                        track_x,
                        track_w,
                        min,
                        max,
                        discrete,
                        track_x + track_w * 0.5
                    ),
                    50.0
                );
            }
            other => panic!("expected slider hit, got {other:?}"),
        }
        // Ask submit button sits at bottom right of the stage.
        let [sx, sy, sw, sh] = ui.layout.stage_rect();
        assert_eq!(ui.hit_test(sx + sw - 30.0, sy + sh - 32.0), Hit::AskSubmit);
    }

    #[test]
    fn ask_field_supports_utf8_cursor_and_japanese_ime() {
        let mut field = AskField::default();
        field.insert("こんにちは");
        assert_eq!(field.text, "こんにちは");
        assert!(field.move_left());
        assert!(field.move_left());
        field.set_preedit("せかい".into(), Some((0, "せかい".len())));
        let (disp, _, span) = field.display();
        assert_eq!(disp, "こんにせかいちは");
        assert!(span.is_some());
        field.commit("世界");
        assert_eq!(field.text, "こんに世界ちは");
        assert!(field.backspace());
        assert_eq!(field.text, "こんに世ちは");
        assert!(field.delete());
        assert_eq!(field.text, "こんに世は");
        assert_eq!(field.take_submit(), "こんに世は");
        assert!(field.text.is_empty());
    }

    #[test]
    fn language_tags_and_error_localization() {
        assert_eq!(Language::from_tag("ja_JP.UTF-8"), Language::Ja);
        assert_eq!(Language::from_tag("ja-JP"), Language::Ja);
        assert_eq!(Language::from_tag("en_US.UTF-8"), Language::En);
        assert!(
            localize_error(Language::Ja, "This is a Scratch 2.0 project.").contains("Scratch 2.0")
        );
        assert!(
            localize_error(Language::En, "This is a Scratch 2.0 project.").contains("Scratch 2.0")
        );
    }
}
