//! Window, winit event loop (`ControlFlow::Wait`), keyboard/mouse/IME input, async `rfd` file dialog,
//! drag-and-drop, macOS `application:openURLs:`.

use crate::picture::Mailbox;
use crate::prefs::{Prefs, Switch};
use crate::present::Presenter;
use crate::session::{Command, SessionEvent, SessionHandle};
use crate::ui::{BAR_HEIGHT, DEFAULT_STAGE_H, DEFAULT_STAGE_W, Hit, Language, Screen, Ui};
use anyhow::{Context, Result};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use winit::application::ApplicationHandler;
use winit::dpi::{LogicalPosition, LogicalSize};
use winit::event::{ElementState, Ime, KeyEvent, MouseButton, MouseScrollDelta, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::keyboard::{Key, ModifiersState, NamedKey, PhysicalKey};
use winit::window::{Fullscreen, Window, WindowAttributes, WindowId};

/// Launch options passed from `main.rs`.
#[derive(Clone, Debug, Default)]
pub struct Launch {
    pub initial_file: Option<PathBuf>,
    pub engine_dir: Option<PathBuf>,
    pub timing: bool,
    pub turbo: bool,
    /// Starts with the options open.
    pub options: bool,
    pub fps: Option<f64>,
}

#[derive(Debug)]
enum AppEvent {
    Session(SessionEvent),
    FilePicked(Option<PathBuf>),
    OpenFile(PathBuf),
}

/// Maps a winit logical key to the DOM `KeyboardEvent.key` name expected by `rw_native_engine::input::key`.
pub fn winit_key_to_dom(key: &Key) -> Option<String> {
    match key {
        Key::Named(named) => {
            let name = match named {
                NamedKey::Space => " ",
                NamedKey::ArrowLeft => "ArrowLeft",
                NamedKey::ArrowUp => "ArrowUp",
                NamedKey::ArrowRight => "ArrowRight",
                NamedKey::ArrowDown => "ArrowDown",
                NamedKey::Enter => "Enter",
                NamedKey::Backspace => "Backspace",
                NamedKey::Delete => "Delete",
                NamedKey::Shift => "Shift",
                NamedKey::CapsLock => "CapsLock",
                NamedKey::ScrollLock => "ScrollLock",
                NamedKey::Control => "Control",
                NamedKey::Escape => "Escape",
                NamedKey::Insert => "Insert",
                NamedKey::Home => "Home",
                NamedKey::End => "End",
                NamedKey::PageUp => "PageUp",
                NamedKey::PageDown => "PageDown",
                _ => return None,
            };
            Some(name.to_owned())
        }
        Key::Character(s) => (s.encode_utf16().count() == 1).then(|| s.to_string()),
        Key::Unidentified(_) | Key::Dead(_) => None,
    }
}

/// Converts winit's `MouseScrollDelta` into DOM `WheelEvent.deltaY` (negative = scroll up) and list scroll steps.
pub fn scroll_delta_to_dom(delta: MouseScrollDelta) -> (f64, isize) {
    match delta {
        MouseScrollDelta::LineDelta(_, y) => {
            let dom_dy = -f64::from(y);
            let lines = if y > 0.0 {
                -(y.ceil() as isize).max(1)
            } else if y < 0.0 {
                ((-y).ceil() as isize).max(1)
            } else {
                0
            };
            (dom_dy, lines)
        }
        MouseScrollDelta::PixelDelta(pos) => {
            let dom_dy = -pos.y;
            let lines = if pos.y > 0.0 {
                -1
            } else if pos.y < 0.0 {
                1
            } else {
                0
            };
            (dom_dy, lines)
        }
    }
}

#[derive(Clone, Debug)]
struct ActiveSlider {
    id: String,
    track_x: f32,
    track_w: f32,
    min: f64,
    max: f64,
    discrete: bool,
}

/// Runs the native player window on the main thread until closed.
pub fn run(launch: Launch) -> Result<()> {
    let event_loop = EventLoop::<AppEvent>::with_user_event()
        .build()
        .context("failed to create event loop")?;
    event_loop.set_control_flow(ControlFlow::Wait);
    let proxy = event_loop.create_proxy();

    #[cfg(target_os = "macos")]
    macos_open::install(proxy.clone());

    let mut prefs = Prefs::load();
    // The command line counts for this start only.
    let kept = prefs.clone();
    if launch.turbo {
        prefs.turbo = Some(true);
    }
    prefs.fps = launch.fps.or(prefs.fps);
    let saves = prefs == kept;
    let mailbox = Mailbox::default();
    let session_proxy = proxy.clone();
    let (session, session_join) = SessionHandle::spawn(
        launch.engine_dir.clone(),
        launch.timing,
        prefs.clone(),
        mailbox.clone(),
        move |ev| {
            let _ = session_proxy.send_event(AppEvent::Session(ev));
        },
    )?;

    let mut app = PlayerApp {
        launch,
        proxy,
        session,
        window: None,
        painter: None,
        mailbox,
        ui: Ui::new(
            Language::detect(),
            (DEFAULT_STAGE_W * 2.0) as f32,
            (DEFAULT_STAGE_H * 2.0) as f32 + BAR_HEIGHT,
        ),
        scale_factor: 1.0,
        modifiers: ModifiersState::empty(),
        pressed_keys: HashMap::new(),
        pointer: (0.0, 0.0),
        pointer_on_stage: false,
        active_slider: None,
        visible: true,
        startup_opened: false,
        saves,
    };

    app.ui.set_prefs(prefs);
    app.ui.open_options(app.launch.options);
    event_loop.run_app(&mut app).context("event loop failed")?;
    app.session.send(Command::Quit);
    let _ = session_join.join();
    drop(app.painter.take());
    Ok(())
}

struct PlayerApp {
    launch: Launch,
    proxy: EventLoopProxy<AppEvent>,
    session: SessionHandle,
    window: Option<Arc<Window>>,
    painter: Option<Presenter>,
    /// Pictures of the stage on their way from the scripts to the drawing thread.
    mailbox: Mailbox,
    ui: Ui,
    scale_factor: f64,
    modifiers: ModifiersState,
    /// Tracks which DOM key name each held physical key pressed, so modifier changes never leave a key stuck.
    pressed_keys: HashMap<PhysicalKey, String>,
    pointer: (f32, f32),
    pointer_on_stage: bool,
    active_slider: Option<ActiveSlider>,
    visible: bool,
    startup_opened: bool,
    /// Whether changed options are kept for the next start.
    saves: bool,
}

impl PlayerApp {
    fn open_path(&mut self, path: PathBuf) {
        self.release_all_keys();
        self.active_slider = None;
        self.pointer_on_stage = false;
        self.session.send(Command::Open(path));
    }

    fn change_prefs(&mut self, change: impl FnOnce(&mut Prefs)) {
        let mut prefs = self.ui.prefs.clone();
        change(&mut prefs);
        if self.saves {
            prefs.save();
        }
        self.session.send(Command::SetPrefs(prefs.clone()));
        self.ui.set_prefs(prefs);
        self.sync_overlay_and_redraw();
    }

    fn flip(&mut self, switch: Switch) {
        let own = self.ui.own.clone();
        self.change_prefs(|prefs| prefs.toggle(&own, switch));
    }

    fn show_options(&mut self, open: bool) {
        self.ui.open_options(open);
        self.sync_overlay_and_redraw();
    }

    fn open_file_dialog(&mut self) {
        if self.ui.dialog_open {
            return;
        }
        let Some(window) = self.window.as_ref() else {
            return;
        };
        self.ui.dialog_open = true;
        let strings = self.ui.lang.strings();
        // On macOS, `AsyncFileDialog::pick_file()` must be initiated on the main thread.
        let future = rfd::AsyncFileDialog::new()
            .set_title(strings.dialog_title)
            .add_filter(strings.filter_sb3, &["sb3"])
            .set_parent(window.as_ref())
            .pick_file();
        let proxy = self.proxy.clone();
        let _ = std::thread::Builder::new()
            .name("fastwarp-file-dialog".into())
            .spawn(move || {
                let picked = pollster::block_on(future).map(|handle| handle.path().to_path_buf());
                let _ = proxy.send_event(AppEvent::FilePicked(picked));
            });
    }

    fn toggle_fullscreen(&mut self) {
        let Some(window) = self.window.as_ref() else {
            return;
        };
        let next = window.fullscreen().is_none();
        window.set_fullscreen(next.then_some(Fullscreen::Borderless(None)));
        self.ui.set_fullscreen(next);
        self.sync_overlay_and_redraw();
    }

    fn exit_fullscreen(&mut self) {
        let Some(window) = self.window.as_ref() else {
            return;
        };
        if window.fullscreen().is_some() {
            window.set_fullscreen(None);
            self.ui.set_fullscreen(false);
            self.sync_overlay_and_redraw();
        }
    }

    fn release_all_keys(&mut self) {
        if !self.pressed_keys.is_empty() {
            self.pressed_keys.clear();
            self.session.send(Command::ReleaseAllKeys);
        }
    }

    fn sync_overlay_and_redraw(&mut self) {
        if self.ui.rebuild_if_dirty() {
            if let Some(painter) = &mut self.painter {
                painter.set_overlay(&self.ui.overlay);
            }
            self.update_ime_cursor();
        }
    }

    fn request_redraw(&self) {
        if self.visible {
            if let Some(window) = &self.window {
                window.request_redraw();
            }
        }
    }

    fn update_ime_allowed(&self) {
        if let Some(window) = &self.window {
            let active = self.ui.ask.is_some();
            window.set_ime_allowed(active);
            if active {
                self.update_ime_cursor();
            }
        }
    }

    fn update_ime_cursor(&self) {
        if let (Some(window), Some([x, y, w, h])) = (&self.window, self.ui.ime_cursor_area()) {
            window.set_ime_cursor_area(
                LogicalPosition::new(x as f64, y as f64),
                LogicalSize::new(w as f64, h as f64),
            );
        }
    }

    fn submit_ask(&mut self) {
        if self.ui.ask.is_none() {
            return;
        }
        let answer = self.ui.ask_field.take_submit();
        self.ui.mark_dirty();
        self.sync_overlay_and_redraw();
        self.session.send(Command::Answer(answer));
    }

    fn handle_key_event(&mut self, event: KeyEvent) {
        let is_down = event.state == ElementState::Pressed;

        // Release always clears any physical key pressed earlier, even if an ask box opened in between.
        if !is_down {
            if let Some(dom) = self.pressed_keys.remove(&event.physical_key) {
                self.session.send(Command::Key {
                    name: dom,
                    down: false,
                });
            }
            return;
        }

        // App-level shortcuts (ignore key repeat so holding Cmd+O or F11 never spams).
        if !event.repeat && self.try_shortcut(&event) {
            return;
        }

        if self.ui.rate_field.is_some() {
            self.handle_rate_key(&event);
            return;
        }

        // Route typing to the "ask and wait" text field whenever a question is active.
        if self.ui.ask.is_some() {
            self.handle_ask_key(&event);
            return;
        }

        // Repeat events must not re-fire what a browser's player ignores (`engine/web/host/player.js`).
        if event.repeat {
            return;
        }

        if let Some(dom) = winit_key_to_dom(&event.logical_key) {
            self.pressed_keys.insert(event.physical_key, dom.clone());
            self.session.send(Command::Key {
                name: dom,
                down: true,
            });
        }
    }

    fn try_shortcut(&mut self, event: &KeyEvent) -> bool {
        let primary = if cfg!(target_os = "macos") {
            self.modifiers.super_key()
        } else {
            self.modifiers.control_key()
        };
        match &event.logical_key {
            Key::Named(NamedKey::F11) => {
                self.toggle_fullscreen();
                true
            }
            Key::Named(NamedKey::Escape) if self.ui.rate_field.is_some() => {
                self.ui.take_rate();
                self.sync_overlay_and_redraw();
                true
            }
            Key::Named(NamedKey::Escape) if self.ui.options_open => {
                self.show_options(false);
                true
            }
            Key::Character(s) if primary && s.as_str() == "," => {
                self.show_options(!self.ui.options_open);
                true
            }
            Key::Named(NamedKey::Escape)
                if self.ui.fullscreen && !self.ui.ask_field.is_composing() =>
            {
                self.exit_fullscreen();
                true
            }
            Key::Character(s)
                if primary && !self.modifiers.alt_key() && s.eq_ignore_ascii_case("o") =>
            {
                self.open_file_dialog();
                true
            }
            Key::Character(s)
                if cfg!(target_os = "macos")
                    && self.modifiers.super_key()
                    && self.modifiers.control_key()
                    && s.eq_ignore_ascii_case("f") =>
            {
                self.toggle_fullscreen();
                true
            }
            _ => false,
        }
    }

    /// Takes over the frame rate typed, if there is one.
    fn finish_rate(&mut self) {
        if self.ui.rate_field.is_some() {
            match self.ui.take_rate() {
                Some(rate) => self.change_prefs(|prefs| prefs.fps = Some(rate)),
                None => self.sync_overlay_and_redraw(),
            }
        }
    }

    fn handle_rate_key(&mut self, event: &KeyEvent) {
        if event.logical_key == Key::Named(NamedKey::Enter) {
            self.finish_rate();
            return;
        }
        let Some(field) = &mut self.ui.rate_field else {
            return;
        };
        match &event.logical_key {
            Key::Named(NamedKey::Backspace) => _ = field.backspace(),
            Key::Named(NamedKey::Delete) => _ = field.delete(),
            Key::Named(NamedKey::ArrowLeft) => _ = field.move_left(),
            Key::Named(NamedKey::ArrowRight) => _ = field.move_right(),
            Key::Named(NamedKey::Home) => _ = field.move_home(),
            Key::Named(NamedKey::End) => _ = field.move_end(),
            _ => {
                let text = event.text.as_deref().unwrap_or("");
                let number = |c: char| c.is_ascii_digit() || c == '.';
                if field.text.len() + text.len() <= 6 && text.chars().all(number) {
                    field.insert(text);
                }
            }
        }
        self.ui.mark_dirty();
        self.sync_overlay_and_redraw();
    }

    fn handle_ask_key(&mut self, event: &KeyEvent) {
        if self.ui.ask_field.is_composing() {
            return;
        }
        let changed = match &event.logical_key {
            Key::Named(NamedKey::Enter) => {
                self.submit_ask();
                return;
            }
            Key::Named(NamedKey::Backspace) => self.ui.ask_field.backspace(),
            Key::Named(NamedKey::Delete) => self.ui.ask_field.delete(),
            Key::Named(NamedKey::ArrowLeft) => {
                if self.modifiers.super_key() {
                    self.ui.ask_field.move_home()
                } else {
                    self.ui.ask_field.move_left()
                }
            }
            Key::Named(NamedKey::ArrowRight) => {
                if self.modifiers.super_key() {
                    self.ui.ask_field.move_end()
                } else {
                    self.ui.ask_field.move_right()
                }
            }
            Key::Named(NamedKey::Home) => self.ui.ask_field.move_home(),
            Key::Named(NamedKey::End) => self.ui.ask_field.move_end(),
            _ => {
                if !self.modifiers.control_key() && !self.modifiers.super_key() {
                    if let Some(text) = event.text.as_deref() {
                        let before = self.ui.ask_field.text.len();
                        self.ui.ask_field.insert(text);
                        self.ui.ask_field.text.len() != before
                    } else {
                        false
                    }
                } else {
                    false
                }
            }
        };
        if changed {
            self.ui.mark_dirty();
            self.sync_overlay_and_redraw();
        }
    }

    fn handle_ime(&mut self, ime: Ime) {
        if self.ui.ask.is_none() {
            return;
        }
        match ime {
            Ime::Preedit(text, cursor) => {
                self.ui.ask_field.set_preedit(text, cursor);
                self.ui.mark_dirty();
                self.sync_overlay_and_redraw();
            }
            Ime::Commit(text) => {
                self.ui.ask_field.commit(&text);
                self.ui.mark_dirty();
                self.sync_overlay_and_redraw();
            }
            Ime::Enabled | Ime::Disabled => {}
        }
    }

    fn handle_mouse_input(&mut self, state: ElementState, button: MouseButton) {
        let btn = match button {
            MouseButton::Left => 0,
            MouseButton::Middle => 1,
            MouseButton::Right => 2,
            MouseButton::Back => 3,
            MouseButton::Forward => 4,
            MouseButton::Other(n) => n as u32,
        };
        let (lx, ly) = self.pointer;

        if state == ElementState::Released {
            if self.active_slider.take().is_some() {
                return;
            }
            if self.pointer_on_stage {
                self.pointer_on_stage = false;
                let (sx, sy) = self.ui.layout.window_to_stage(lx, ly);
                self.session.send(Command::Mouse {
                    x: sx,
                    y: sy,
                    down: Some(false),
                    button: btn,
                });
            }
            return;
        }

        let hit = self.ui.hit_test(lx, ly);
        if !matches!(hit, Hit::RateField | Hit::PickRate(_)) {
            self.finish_rate();
        }
        if self.ui.options_open && matches!(hit, Hit::Stage | Hit::Background) {
            // This click only closes the options.
            self.show_options(false);
            return;
        }
        match hit {
            Hit::Options => self.show_options(!self.ui.options_open),
            Hit::PickRate(rate) => {
                self.ui.take_rate();
                self.change_prefs(|prefs| prefs.fps = rate);
            }
            Hit::RateField => {
                self.ui.edit_rate();
                self.sync_overlay_and_redraw();
            }
            Hit::PickVolume(volume) => self.change_prefs(|prefs| prefs.volume = volume),
            Hit::Flip(switch) => self.flip(switch),
            Hit::Flag if self.modifiers.shift_key() => {
                // Shift+clicking the green flag toggles Turbo Mode, matching Scratch / TurboWarp.
                self.flip(Switch::Turbo);
            }
            Hit::Flag => self.session.send(Command::GreenFlag),
            Hit::Pause => self.session.send(Command::SetPaused(!self.ui.paused)),
            Hit::Stop => self.session.send(Command::Stop),
            Hit::Sound => {
                let next = !self.ui.muted;
                self.ui.set_muted(next);
                self.session.send(Command::SetMuted(next));
                self.sync_overlay_and_redraw();
            }
            Hit::Fullscreen => self.toggle_fullscreen(),
            Hit::OpenButton => self.open_file_dialog(),
            Hit::AskSubmit => self.submit_ask(),
            Hit::AskInput => self.update_ime_cursor(),
            Hit::MonitorSlider {
                id,
                track_x,
                track_w,
                min,
                max,
                discrete,
            } => {
                let val = Hit::slider_value(track_x, track_w, min, max, discrete, lx);
                self.active_slider = Some(ActiveSlider {
                    id: id.clone(),
                    track_x,
                    track_w,
                    min,
                    max,
                    discrete,
                });
                self.session.send(Command::MonitorSlider { id, value: val });
            }
            Hit::MonitorList { .. } | Hit::OptionsPanel | Hit::Toolbar | Hit::Background => {}
            Hit::Stage => {
                if self.ui.screen == Screen::Running {
                    self.pointer_on_stage = true;
                    let (sx, sy) = self.ui.layout.window_to_stage(lx, ly);
                    self.session.send(Command::Mouse {
                        x: sx,
                        y: sy,
                        down: Some(true),
                        button: btn,
                    });
                }
            }
        }
    }

    fn handle_mouse_wheel(&mut self, delta: MouseScrollDelta) {
        let (dom_dy, lines) = scroll_delta_to_dom(delta);
        if let Hit::MonitorList { id, .. } = self.ui.hit_test(self.pointer.0, self.pointer.1) {
            if lines != 0 {
                if let Some(m) = self.ui.monitors.iter().find(|m| m.id == id) {
                    let next = m.scroll_top.saturating_add_signed(lines);
                    self.session.send(Command::MonitorScroll { id, top: next });
                }
            }
            return;
        }
        if self.ui.screen == Screen::Running && dom_dy != 0.0 {
            self.session.send(Command::Wheel { dy: dom_dy });
        }
    }

    fn handle_session_event(&mut self, ev: SessionEvent) {
        match ev {
            SessionEvent::Loading { name } => {
                self.ui.set_loading(name.clone());
                if let Some(w) = &self.window {
                    w.set_title(&format!("{name} - {}", self.ui.lang.strings().app_title));
                }
                self.update_ime_allowed();
                self.sync_overlay_and_redraw();
            }
            SessionEvent::Loaded { name, own } => {
                self.ui.set_loaded(name.clone(), own);
                if let Some(w) = &self.window {
                    w.set_title(&format!("{name} - {}", self.ui.lang.strings().app_title));
                }
                self.sync_overlay_and_redraw();
            }
            SessionEvent::Error(msg) => {
                self.ui.set_error(msg);
                self.update_ime_allowed();
                self.sync_overlay_and_redraw();
            }
            SessionEvent::Notice(msg) => {
                self.ui.set_notice(Some(msg));
                self.sync_overlay_and_redraw();
            }
            SessionEvent::Ask(ask) => {
                self.ui.set_ask(ask);
                self.update_ime_allowed();
                self.sync_overlay_and_redraw();
            }
            SessionEvent::Monitors(monitors) => {
                self.ui.set_monitors(monitors);
                self.sync_overlay_and_redraw();
            }
            SessionEvent::Paused(paused) => {
                self.ui.set_paused(paused);
                self.sync_overlay_and_redraw();
            }
        }
    }
}

impl ApplicationHandler<AppEvent> for PlayerApp {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.window.is_none() {
            let title = self.ui.lang.strings().app_title;
            let attrs = WindowAttributes::default()
                .with_title(title)
                .with_inner_size(LogicalSize::new(
                    DEFAULT_STAGE_W * 2.0,
                    DEFAULT_STAGE_H * 2.0 + BAR_HEIGHT as f64,
                ))
                .with_min_inner_size(LogicalSize::new(320.0, 276.0));
            match event_loop.create_window(attrs) {
                Ok(win) => {
                    let win = Arc::new(win);
                    self.scale_factor = win.scale_factor();
                    let phys = win.inner_size();
                    let logical = phys.to_logical::<f32>(self.scale_factor);
                    self.ui.set_window_size(logical.width, logical.height);
                    self.ui.rebuild_if_dirty();
                    // The surface has to be made on this thread; from then on another one draws.
                    match Presenter::new(
                        win.clone(),
                        phys.width,
                        phys.height,
                        self.scale_factor,
                        self.mailbox.clone(),
                    ) {
                        Ok(mut painter) => {
                            painter.set_overlay(&self.ui.overlay);
                            self.painter = Some(painter);
                        }
                        Err(err) => {
                            rfd::MessageDialog::new()
                                .set_title(title)
                                .set_description(format!("{err:#}"))
                                .set_level(rfd::MessageLevel::Error)
                                .show();
                            event_loop.exit();
                            return;
                        }
                    }
                    win.request_redraw();
                    self.window = Some(win);
                }
                Err(err) => {
                    log::error!("failed to create window: {err}");
                    event_loop.exit();
                    return;
                }
            }
        }

        if !self.startup_opened {
            self.startup_opened = true;
            #[cfg(target_os = "macos")]
            let mac_file = macos_open::take_pending().into_iter().last();
            #[cfg(not(target_os = "macos"))]
            let mac_file: Option<PathBuf> = None;

            if let Some(path) = mac_file.or_else(|| self.launch.initial_file.clone()) {
                self.open_path(path);
            } else {
                self.open_file_dialog();
            }
        }
    }

    fn user_event(&mut self, _event_loop: &ActiveEventLoop, event: AppEvent) {
        match event {
            AppEvent::Session(ev) => self.handle_session_event(ev),
            AppEvent::FilePicked(picked) => {
                self.ui.dialog_open = false;
                if let Some(path) = picked {
                    self.open_path(path);
                } else {
                    // Cancelled: keep the welcome/error screen with the "ファイルを開く" / "Open file" button visible.
                    self.ui.mark_dirty();
                    self.sync_overlay_and_redraw();
                }
            }
            AppEvent::OpenFile(path) => self.open_path(path),
        }
    }

    fn window_event(
        &mut self,
        event_loop: &ActiveEventLoop,
        _window_id: WindowId,
        event: WindowEvent,
    ) {
        match event {
            WindowEvent::CloseRequested => {
                event_loop.exit();
            }
            WindowEvent::Resized(size) => {
                self.visible = size.width > 0 && size.height > 0;
                if self.visible {
                    if let Some(painter) = &mut self.painter {
                        painter.resize(size.width, size.height, self.scale_factor);
                    }
                    let logical = size.to_logical::<f32>(self.scale_factor);
                    self.ui.set_window_size(logical.width, logical.height);
                    self.ui.mark_dirty();
                    self.sync_overlay_and_redraw();
                }
            }
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                self.scale_factor = scale_factor;
                if let Some(win) = &self.window {
                    let size = win.inner_size();
                    if let Some(painter) = &mut self.painter {
                        painter.resize(size.width, size.height, self.scale_factor);
                    }
                    let logical = size.to_logical::<f32>(self.scale_factor);
                    self.ui.set_window_size(logical.width, logical.height);
                    self.ui.mark_dirty();
                    self.sync_overlay_and_redraw();
                }
            }
            WindowEvent::Occluded(occluded) => {
                self.visible = !occluded;
                if self.visible {
                    self.request_redraw();
                }
            }
            WindowEvent::Focused(false) => {
                self.release_all_keys();
                self.active_slider = None;
            }
            WindowEvent::ModifiersChanged(mods) => {
                self.modifiers = mods.state();
            }
            WindowEvent::KeyboardInput { event, .. } => self.handle_key_event(event),
            WindowEvent::Ime(ime) => self.handle_ime(ime),
            WindowEvent::CursorMoved { position, .. } => {
                let logical = position.to_logical::<f32>(self.scale_factor);
                self.pointer = (logical.x, logical.y);
                if let Some(slider) = &self.active_slider {
                    let val = Hit::slider_value(
                        slider.track_x,
                        slider.track_w,
                        slider.min,
                        slider.max,
                        slider.discrete,
                        logical.x,
                    );
                    self.session.send(Command::MonitorSlider {
                        id: slider.id.clone(),
                        value: val,
                    });
                    return;
                }
                if self.ui.on_pointer_move(logical.x, logical.y) {
                    self.sync_overlay_and_redraw();
                }
                if self.ui.screen == Screen::Running {
                    let (sx, sy) = self.ui.layout.window_to_stage(logical.x, logical.y);
                    self.session.send(Command::Mouse {
                        x: sx,
                        y: sy,
                        down: None,
                        button: 0,
                    });
                }
            }
            WindowEvent::MouseInput { state, button, .. } => self.handle_mouse_input(state, button),
            WindowEvent::MouseWheel { delta, .. } => self.handle_mouse_wheel(delta),
            WindowEvent::HoveredFile(_) => {
                self.ui.set_file_hovered(true);
                self.sync_overlay_and_redraw();
            }
            WindowEvent::HoveredFileCancelled => {
                self.ui.set_file_hovered(false);
                self.sync_overlay_and_redraw();
            }
            WindowEvent::DroppedFile(path) => {
                self.ui.set_file_hovered(false);
                self.sync_overlay_and_redraw();
                self.open_path(path);
            }
            WindowEvent::RedrawRequested => {
                if self.visible {
                    if let Some(painter) = &self.painter {
                        painter.redraw();
                    }
                }
            }
            _ => {}
        }
    }
}

/// macOS `application:openURLs:` bridge added dynamically onto winit's `WinitApplicationDelegate`.
///
/// winit 0.30 does not forward Finder double-clicks / Dock drops (`application:openURLs:`). Adding this method
/// before `run_app` delivers any opened `.sb3` paths directly into our event loop.
#[cfg(target_os = "macos")]
mod macos_open {
    use super::AppEvent;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{ffi, sel};
    use objc2_foundation::{NSArray, NSURL};
    use std::path::PathBuf;
    use std::sync::{Mutex, OnceLock};
    use winit::event_loop::EventLoopProxy;

    static PROXY: OnceLock<EventLoopProxy<AppEvent>> = OnceLock::new();
    static PENDING: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

    pub fn install(proxy: EventLoopProxy<AppEvent>) {
        let _ = PROXY.set(proxy);
        let Some(cls) = AnyClass::get(c"WinitApplicationDelegate") else {
            return;
        };
        // SAFETY: signature `v@:@@` matches `-(void)application:(NSApplication *)sender openURLs:(NSArray<NSURL *> *)urls`.
        unsafe {
            let imp: Imp = std::mem::transmute::<
                unsafe extern "C-unwind" fn(
                    *mut AnyObject,
                    Sel,
                    *mut AnyObject,
                    *mut NSArray<NSURL>,
                ),
                Imp,
            >(open_urls);
            let _ = ffi::class_addMethod(
                cls as *const AnyClass as *mut AnyClass,
                sel!(application:openURLs:),
                imp,
                c"v@:@@".as_ptr(),
            );
        }
    }

    pub fn take_pending() -> Vec<PathBuf> {
        std::mem::take(&mut *PENDING.lock().unwrap_or_else(|e| e.into_inner()))
    }

    unsafe extern "C-unwind" fn open_urls(
        _this: *mut AnyObject,
        _sel: Sel,
        _app: *mut AnyObject,
        urls: *mut NSArray<NSURL>,
    ) {
        if urls.is_null() {
            return;
        }
        // SAFETY: AppKit passes a valid `NSArray<NSURL *>` on the main thread.
        let urls = unsafe { &*urls };
        let count = urls.count();
        for i in 0..count {
            let url = urls.objectAtIndex(i);
            if url.isFileURL() {
                if let Some(path) = url.path() {
                    let pb = PathBuf::from(path.to_string());
                    if let Ok(mut pending) = PENDING.lock() {
                        pending.push(pb.clone());
                    }
                    if let Some(proxy) = PROXY.get() {
                        let _ = proxy.send_event(AppEvent::OpenFile(pb));
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rw_native_engine::input::dom_key_to_scratch;
    use winit::keyboard::{NativeKey, SmolStr};

    #[test]
    fn key_names_map_to_dom_and_scratch() {
        let cases = [
            (Key::Named(NamedKey::Space), Some(" "), Some("space")),
            (
                Key::Named(NamedKey::ArrowLeft),
                Some("ArrowLeft"),
                Some("left arrow"),
            ),
            (
                Key::Named(NamedKey::ArrowUp),
                Some("ArrowUp"),
                Some("up arrow"),
            ),
            (
                Key::Named(NamedKey::ArrowRight),
                Some("ArrowRight"),
                Some("right arrow"),
            ),
            (
                Key::Named(NamedKey::ArrowDown),
                Some("ArrowDown"),
                Some("down arrow"),
            ),
            (Key::Named(NamedKey::Enter), Some("Enter"), Some("enter")),
            (
                Key::Named(NamedKey::Backspace),
                Some("Backspace"),
                Some("backspace"),
            ),
            (Key::Named(NamedKey::Delete), Some("Delete"), Some("delete")),
            (Key::Named(NamedKey::Shift), Some("Shift"), Some("shift")),
            (
                Key::Named(NamedKey::Control),
                Some("Control"),
                Some("control"),
            ),
            (Key::Named(NamedKey::Escape), Some("Escape"), Some("escape")),
            (
                Key::Named(NamedKey::PageDown),
                Some("PageDown"),
                Some("page down"),
            ),
            (Key::Character(SmolStr::new("a")), Some("a"), Some("a")),
            (Key::Character(SmolStr::new("A")), Some("A"), Some("A")),
            (Key::Character(SmolStr::new("5")), Some("5"), Some("5")),
            (Key::Character(SmolStr::new("!")), Some("!"), Some("!")),
            (Key::Character(SmolStr::new("ß")), Some("ß"), Some("ß")),
            (Key::Named(NamedKey::Alt), None, None),
            (Key::Dead(Some('^')), None, None),
            (Key::Unidentified(NativeKey::Unidentified), None, None),
            (Key::Character(SmolStr::new("😀")), None, None),
        ];
        for (key, expected_dom, expected_scratch) in cases {
            let dom = winit_key_to_dom(&key);
            assert_eq!(dom.as_deref(), expected_dom, "{key:?}");
            let scratch = dom
                .as_deref()
                .and_then(dom_key_to_scratch)
                .map(|k| k.to_string());
            assert_eq!(scratch.as_deref(), expected_scratch, "{key:?}");
        }
    }

    #[test]
    fn scroll_delta_sign_matches_dom_wheel() {
        // Positive winit y scrolls up -> negative DOM deltaY -> Scratch "up arrow".
        let (dy_up, step_up) = scroll_delta_to_dom(MouseScrollDelta::LineDelta(0.0, 2.0));
        assert!(dy_up < 0.0 && step_up == -2);
        let (dy_down, step_down) = scroll_delta_to_dom(MouseScrollDelta::LineDelta(0.0, -1.0));
        assert!(dy_down > 0.0 && step_down == 1);
    }
}
