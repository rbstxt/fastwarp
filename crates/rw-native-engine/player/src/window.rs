//! Window, winit event loop (`ControlFlow::Wait`), keyboard/mouse/IME input, async `rfd` file dialog,
//! drag-and-drop, macOS `application:openURLs:`, and a lightweight `wgpu` overlay presenter used until `gpu/` lands.

use crate::overlay::{Color, Draw, IconKind, Overlay, Painter};
use crate::session::{Command, SessionEvent, SessionHandle};
use crate::ui::{BAR_HEIGHT, DEFAULT_STAGE_H, DEFAULT_STAGE_W, Hit, Language, Screen, Ui};
use anyhow::{Context, Result};
use std::collections::HashMap;
use std::fmt::Write as _;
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
    let event_loop = EventLoop::<AppEvent>::with_user_event().build().context("failed to create event loop")?;
    event_loop.set_control_flow(ControlFlow::Wait);
    let proxy = event_loop.create_proxy();

    #[cfg(target_os = "macos")]
    macos_open::install(proxy.clone());

    let session_proxy = proxy.clone();
    let (session, session_join) = SessionHandle::spawn(launch.engine_dir.clone(), launch.timing, launch.turbo, move |ev| {
        let _ = session_proxy.send_event(AppEvent::Session(ev));
    })?;

    let mut app = PlayerApp {
        launch,
        proxy,
        session,
        window: None,
        painter: Box::new(NullPainter),
        ui: Ui::new(Language::detect(), (DEFAULT_STAGE_W * 2.0) as f32, (DEFAULT_STAGE_H * 2.0) as f32 + BAR_HEIGHT),
        scale_factor: 1.0,
        modifiers: ModifiersState::empty(),
        pressed_keys: HashMap::new(),
        pointer: (0.0, 0.0),
        pointer_on_stage: false,
        active_slider: None,
        visible: true,
        startup_opened: false,
    };

    event_loop.run_app(&mut app).context("event loop failed")?;
    app.session.send(Command::Quit);
    let _ = session_join.join();
    Ok(())
}

struct PlayerApp {
    launch: Launch,
    proxy: EventLoopProxy<AppEvent>,
    session: SessionHandle,
    window: Option<Arc<Window>>,
    painter: Box<dyn Painter>,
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
}

impl PlayerApp {
    fn open_path(&mut self, path: PathBuf) {
        self.release_all_keys();
        self.active_slider = None;
        self.pointer_on_stage = false;
        self.session.send(Command::Open(path));
    }

    fn open_file_dialog(&mut self) {
        if self.ui.dialog_open {
            return;
        }
        let Some(window) = self.window.as_ref() else { return };
        self.ui.dialog_open = true;
        let strings = self.ui.lang.strings();
        // On macOS, `AsyncFileDialog::pick_file()` must be initiated on the main thread.
        let future = rfd::AsyncFileDialog::new()
            .set_title(strings.dialog_title)
            .add_filter(strings.filter_sb3, &["sb3"])
            .set_parent(window.as_ref())
            .pick_file();
        let proxy = self.proxy.clone();
        let _ = std::thread::Builder::new().name("fastwarp-file-dialog".into()).spawn(move || {
            let picked = pollster::block_on(future).map(|handle| handle.path().to_path_buf());
            let _ = proxy.send_event(AppEvent::FilePicked(picked));
        });
    }

    fn toggle_fullscreen(&mut self) {
        let Some(window) = self.window.as_ref() else { return };
        let next = window.fullscreen().is_none();
        window.set_fullscreen(next.then_some(Fullscreen::Borderless(None)));
        self.ui.set_fullscreen(next);
        self.sync_overlay_and_redraw();
    }

    fn exit_fullscreen(&mut self) {
        let Some(window) = self.window.as_ref() else { return };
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
            self.painter.set_overlay(&self.ui.overlay);
            self.update_ime_cursor();
            self.request_redraw();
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
            window.set_ime_cursor_area(LogicalPosition::new(x as f64, y as f64), LogicalSize::new(w as f64, h as f64));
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
                self.session.send(Command::Key { name: dom, down: false });
            }
            return;
        }

        // App-level shortcuts (ignore key repeat so holding Cmd+O or F11 never spams).
        if !event.repeat && self.try_shortcut(&event) {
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
            self.session.send(Command::Key { name: dom, down: true });
        }
    }

    fn try_shortcut(&mut self, event: &KeyEvent) -> bool {
        let primary = if cfg!(target_os = "macos") { self.modifiers.super_key() } else { self.modifiers.control_key() };
        match &event.logical_key {
            Key::Named(NamedKey::F11) => {
                self.toggle_fullscreen();
                true
            }
            Key::Named(NamedKey::Escape) if self.ui.fullscreen && !self.ui.ask_field.is_composing() => {
                self.exit_fullscreen();
                true
            }
            Key::Character(s) if primary && !self.modifiers.alt_key() && s.eq_ignore_ascii_case("o") => {
                self.open_file_dialog();
                true
            }
            Key::Character(s) if cfg!(target_os = "macos") && self.modifiers.super_key() && self.modifiers.control_key() && s.eq_ignore_ascii_case("f") => {
                self.toggle_fullscreen();
                true
            }
            _ => false,
        }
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
                self.session.send(Command::Mouse { x: sx, y: sy, down: Some(false), button: btn });
            }
            return;
        }

        match self.ui.hit_test(lx, ly) {
            Hit::Flag if self.modifiers.shift_key() => {
                // Shift+clicking the green flag toggles Turbo Mode, matching Scratch / TurboWarp.
                let next = !self.ui.turbo;
                self.ui.set_turbo(next);
                self.session.send(Command::SetTurbo(next));
                self.sync_overlay_and_redraw();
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
            Hit::MonitorSlider { id, track_x, track_w, min, max, discrete } => {
                let val = Hit::slider_value(track_x, track_w, min, max, discrete, lx);
                self.active_slider = Some(ActiveSlider { id: id.clone(), track_x, track_w, min, max, discrete });
                self.session.send(Command::MonitorSlider { id, value: val });
            }
            Hit::MonitorList { .. } | Hit::Toolbar | Hit::Background => {}
            Hit::Stage => {
                if self.ui.screen == Screen::Running {
                    self.pointer_on_stage = true;
                    let (sx, sy) = self.ui.layout.window_to_stage(lx, ly);
                    self.session.send(Command::Mouse { x: sx, y: sy, down: Some(true), button: btn });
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
            SessionEvent::Loaded { name, width, height, turbo, framerate: _ } => {
                self.ui.set_loaded(name.clone(), width, height, turbo);
                self.painter.set_stage_size(width as f32, height as f32);
                if let Some(fps) = self.launch.fps {
                    self.session.send(Command::SetFramerate(fps));
                }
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
            SessionEvent::FrameReady => {
                // Only redraw when the overlay changed (or once GPU stage rendering lands, when a new frame arrives).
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
                .with_inner_size(LogicalSize::new(DEFAULT_STAGE_W * 2.0, DEFAULT_STAGE_H * 2.0 + BAR_HEIGHT as f64))
                .with_min_inner_size(LogicalSize::new(320.0, 276.0));
            match event_loop.create_window(attrs) {
                Ok(win) => {
                    let win = Arc::new(win);
                    self.scale_factor = win.scale_factor();
                    let phys = win.inner_size();
                    let logical = phys.to_logical::<f32>(self.scale_factor);
                    self.ui.set_window_size(logical.width, logical.height);
                    self.ui.rebuild_if_dirty();
                    self.painter = WgpuOverlayPainter::new(win.clone(), phys.width, phys.height, self.scale_factor)
                        .map(|p| Box::new(p) as Box<dyn Painter>)
                        .unwrap_or_else(|| Box::new(NullPainter));
                    self.painter.set_overlay(&self.ui.overlay);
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

    fn window_event(&mut self, event_loop: &ActiveEventLoop, _window_id: WindowId, event: WindowEvent) {
        match event {
            WindowEvent::CloseRequested => {
                event_loop.exit();
            }
            WindowEvent::Resized(size) => {
                self.visible = size.width > 0 && size.height > 0;
                self.painter.set_visible(self.visible);
                if self.visible {
                    self.painter.resize(size.width, size.height, self.scale_factor);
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
                    self.painter.resize(size.width, size.height, self.scale_factor);
                    let logical = size.to_logical::<f32>(self.scale_factor);
                    self.ui.set_window_size(logical.width, logical.height);
                    self.ui.mark_dirty();
                    self.sync_overlay_and_redraw();
                }
            }
            WindowEvent::Occluded(occluded) => {
                self.visible = !occluded;
                self.painter.set_visible(self.visible);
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
                    let val = Hit::slider_value(slider.track_x, slider.track_w, slider.min, slider.max, slider.discrete, logical.x);
                    self.session.send(Command::MonitorSlider { id: slider.id.clone(), value: val });
                    return;
                }
                if self.ui.on_pointer_move(logical.x, logical.y) {
                    self.sync_overlay_and_redraw();
                }
                if self.ui.screen == Screen::Running {
                    let (sx, sy) = self.ui.layout.window_to_stage(logical.x, logical.y);
                    self.session.send(Command::Mouse { x: sx, y: sy, down: None, button: 0 });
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
                    self.painter.draw();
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
        let Some(cls) = AnyClass::get(c"WinitApplicationDelegate") else { return };
        // SAFETY: signature `v@:@@` matches `-(void)application:(NSApplication *)sender openURLs:(NSArray<NSURL *> *)urls`.
        unsafe {
            let imp: Imp = std::mem::transmute::<unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject, *mut NSArray<NSURL>), Imp>(open_urls);
            let _ = ffi::class_addMethod(cls as *const AnyClass as *mut AnyClass, sel!(application:openURLs:), imp, c"v@:@@".as_ptr());
        }
    }

    pub fn take_pending() -> Vec<PathBuf> {
        std::mem::take(&mut *PENDING.lock().unwrap_or_else(|e| e.into_inner()))
    }

    unsafe extern "C-unwind" fn open_urls(_this: *mut AnyObject, _sel: Sel, _app: *mut AnyObject, urls: *mut NSArray<NSURL>) {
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

/// No-op painter used if no GPU adapter is available.
struct NullPainter;

impl Painter for NullPainter {
    fn resize(&mut self, _: u32, _: u32, _: f64) {}
    fn set_stage_size(&mut self, _: f32, _: f32) {}
    fn set_overlay(&mut self, _: &Overlay) {}
    fn set_visible(&mut self, _: bool) {}
    fn draw(&mut self) {}
}

/// Minimal `wgpu` + `resvg` overlay presenter used until `gpu/` lands.
///
/// Rasterizes `Overlay` only when its `revision` or pixel size changes and blits it with a single fullscreen triangle.
struct WgpuOverlayPainter {
    surface: wgpu::Surface<'static>,
    device: wgpu::Device,
    queue: wgpu::Queue,
    config: wgpu::SurfaceConfiguration,
    pipeline: wgpu::RenderPipeline,
    bind_layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    bind_group: Option<wgpu::BindGroup>,
    fontdb: Arc<resvg::usvg::fontdb::Database>,
    scale: f64,
    visible: bool,
    last_revision: u64,
    last_size: (u32, u32),
    overlay: Overlay,
}

const OVERLAY_SHADER: &str = r#"
@group(0) @binding(0) var tex: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;

struct Out {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex fn vs(@builtin(vertex_index) i: u32) -> Out {
    let x = f32((i & 1u) << 2u) - 1.0;
    let y = 1.0 - f32((i & 2u) << 1u);
    return Out(vec4<f32>(x, y, 0.0, 1.0), vec2<f32>((x + 1.0) * 0.5, (1.0 - y) * 0.5));
}

@fragment fn fs(in: Out) -> @location(0) vec4<f32> {
    return textureSample(tex, samp, in.uv);
}
"#;

impl WgpuOverlayPainter {
    fn new(window: Arc<Window>, width: u32, height: u32, scale: f64) -> Option<Self> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle());
        let surface = instance.create_surface(window).ok()?;
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            compatible_surface: Some(&surface),
            ..Default::default()
        }))
        .ok()?;
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor::default())).ok()?;
        let mut config = surface.get_default_config(&adapter, width.max(1), height.max(1))?;
        config.present_mode = wgpu::PresentMode::Fifo;
        surface.configure(&device, &config);

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("overlay"),
            source: wgpu::ShaderSource::Wgsl(OVERLAY_SHADER.into()),
        });
        let bind_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("overlay-layout"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("overlay-pipeline-layout"),
            bind_group_layouts: &[Some(&bind_layout)],
            immediate_size: 0,
        });
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("overlay-pipeline"),
            layout: Some(&pipeline_layout),
            vertex: wgpu::VertexState { module: &shader, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: config.format,
                    blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });

        let mut db = resvg::usvg::fontdb::Database::new();
        load_ui_fonts(&mut db);

        Some(Self {
            surface,
            device,
            queue,
            config,
            pipeline,
            bind_layout,
            sampler,
            bind_group: None,
            fontdb: Arc::new(db),
            scale,
            visible: true,
            last_revision: 0,
            last_size: (0, 0),
            overlay: Overlay::default(),
        })
    }

    fn upload_overlay_if_needed(&mut self) {
        let size = (self.config.width.max(1), self.config.height.max(1));
        if self.bind_group.is_some() && self.last_revision == self.overlay.revision && self.last_size == size {
            return;
        }
        let Some(mut pixmap) = resvg::tiny_skia::Pixmap::new(size.0, size.1) else { return };
        let svg = overlay_to_svg(&self.overlay);
        let mut opts = resvg::usvg::Options::default();
        opts.fontdb = self.fontdb.clone();
        if let Ok(tree) = resvg::usvg::Tree::from_str(&svg, &opts) {
            let s = self.scale as f32;
            resvg::render(&tree, resvg::tiny_skia::Transform::from_scale(s, s), &mut pixmap.as_mut());
        }
        let tex_size = wgpu::Extent3d { width: size.0, height: size.1, depth_or_array_layers: 1 };
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("overlay-tex"),
            size: tex_size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8UnormSrgb,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo { texture: &texture, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            pixmap.data(),
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(size.0 * 4), rows_per_image: Some(size.1) },
            tex_size,
        );
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        self.bind_group = Some(self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("overlay-bg"),
            layout: &self.bind_layout,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: wgpu::BindingResource::TextureView(&view) },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::Sampler(&self.sampler) },
            ],
        }));
        self.last_revision = self.overlay.revision;
        self.last_size = size;
    }
}

impl Painter for WgpuOverlayPainter {
    fn resize(&mut self, width: u32, height: u32, scale: f64) {
        self.scale = scale;
        if width > 0 && height > 0 {
            self.config.width = width;
            self.config.height = height;
            self.surface.configure(&self.device, &self.config);
        }
    }

    fn set_stage_size(&mut self, _: f32, _: f32) {}

    fn set_overlay(&mut self, overlay: &Overlay) {
        if self.overlay.revision != overlay.revision {
            self.overlay = overlay.clone();
        }
    }

    fn set_visible(&mut self, visible: bool) { self.visible = visible; }

    fn draw(&mut self) {
        if !self.visible || self.config.width == 0 || self.config.height == 0 {
            return;
        }
        self.upload_overlay_if_needed();
        let frame = match self.surface.get_current_texture() {
            wgpu::CurrentSurfaceTexture::Success(f) | wgpu::CurrentSurfaceTexture::Suboptimal(f) => f,
            wgpu::CurrentSurfaceTexture::Outdated | wgpu::CurrentSurfaceTexture::Lost => {
                self.surface.configure(&self.device, &self.config);
                return;
            }
            _ => return,
        };
        let view = frame.texture.create_view(&wgpu::TextureViewDescriptor::default());
        let bg = self.overlay.background;
        let clear = wgpu::Color {
            r: (bg.r as f64 / 255.0).powf(2.2),
            g: (bg.g as f64 / 255.0).powf(2.2),
            b: (bg.b as f64 / 255.0).powf(2.2),
            a: 1.0,
        };
        let mut encoder = self.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("overlay-enc") });
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("overlay-pass"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(clear), store: wgpu::StoreOp::Store },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            if let Some(bind_group) = &self.bind_group {
                pass.set_pipeline(&self.pipeline);
                pass.set_bind_group(0, bind_group, &[]);
                pass.draw(0..3, 0..1);
            }
        }
        self.queue.submit(Some(encoder.finish()));
        self.queue.present(frame);
    }
}

/// Loads platform UI fonts (including Japanese CJK where present) without requiring `fontdb`'s system-fonts scan.
fn load_ui_fonts(db: &mut resvg::usvg::fontdb::Database) {
    #[cfg(target_os = "macos")]
    let paths: &[&str] = &[
        "/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc",
        "/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/System/Library/Fonts/Helvetica.ttc",
    ];
    #[cfg(target_os = "windows")]
    let paths: &[&str] = &[
        r"C:\Windows\Fonts\YuGothM.ttc",
        r"C:\Windows\Fonts\YuGothB.ttc",
        r"C:\Windows\Fonts\meiryo.ttc",
        r"C:\Windows\Fonts\segoeui.ttf",
        r"C:\Windows\Fonts\segoeuib.ttf",
    ];
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let paths: &[&str] = &[
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    ];
    for path in paths {
        if let Ok(bytes) = std::fs::read(path) {
            db.load_font_data(bytes);
        }
    }
    if let Some(family) = db.faces().find_map(|f| f.families.first().map(|(name, _)| name.clone())) {
        db.set_sans_serif_family(family);
    }
}

/// Converts an `Overlay` into an SVG document in window logical points for `resvg` rasterization.
fn overlay_to_svg(overlay: &Overlay) -> String {
    let mut svg = String::with_capacity(4096);
    let _ = write!(svg, "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{}\" height=\"{}\" viewBox=\"0 0 {} {}\">", overlay.width, overlay.height, overlay.width, overlay.height);
    let mut clip_id = 0usize;
    let mut defs = String::new();
    let mut body = String::new();

    for item in &overlay.items {
        match item {
            Draw::Rect(r) => {
                let _ = write!(
                    body,
                    "<rect x=\"{:.2}\" y=\"{:.2}\" width=\"{:.2}\" height=\"{:.2}\" rx=\"{:.2}\" ry=\"{:.2}\" fill=\"{}\" fill-opacity=\"{:.3}\"",
                    r.x,
                    r.y,
                    r.w,
                    r.h,
                    r.radius,
                    r.radius,
                    hex_color(r.fill),
                    r.fill.alpha_f32()
                );
                if let Some((stroke, width)) = r.stroke {
                    let _ = write!(body, " stroke=\"{}\" stroke-opacity=\"{:.3}\" stroke-width=\"{:.2}\"", hex_color(stroke), stroke.alpha_f32(), width);
                }
                body.push_str("/>");
            }
            Draw::Text(t) => {
                let (anchor, tx) = match t.align {
                    crate::overlay::Align::Left => ("start", t.x),
                    crate::overlay::Align::Center => ("middle", t.x + t.w * 0.5),
                    crate::overlay::Align::Right => ("end", t.x + t.w),
                };
                let ty = t.y + t.h * 0.5 + t.size * 0.35;
                let weight = if t.bold { "700" } else { "400" };
                let clip_attr = if let Some([cx, cy, cw, ch]) = t.clip {
                    clip_id += 1;
                    let _ = write!(defs, "<clipPath id=\"c{clip_id}\"><rect x=\"{cx:.2}\" y=\"{cy:.2}\" width=\"{cw:.2}\" height=\"{ch:.2}\"/></clipPath>");
                    format!(" clip-path=\"url(#c{clip_id})\"")
                } else {
                    String::new()
                };
                let _ = write!(
                    body,
                    "<text{clip_attr} x=\"{tx:.2}\" y=\"{ty:.2}\" font-family=\"Hiragino Sans, Yu Gothic UI, Meiryo, Noto Sans CJK JP, Segoe UI, sans-serif\" font-size=\"{:.2}\" font-weight=\"{weight}\" text-anchor=\"{anchor}\" fill=\"{}\" fill-opacity=\"{:.3}\">{}</text>",
                    t.size,
                    hex_color(t.color),
                    t.color.alpha_f32(),
                    escape_xml(&t.text)
                );
            }
            Draw::Icon(ic) => write_icon_svg(&mut body, ic.kind, ic.x, ic.y, ic.w, ic.h, ic.color),
        }
    }
    if !defs.is_empty() {
        let _ = write!(svg, "<defs>{defs}</defs>");
    }
    svg.push_str(&body);
    svg.push_str("</svg>");
    svg
}

fn hex_color(c: Color) -> String { format!("#{:02x}{:02x}{:02x}", c.r, c.g, c.b) }

fn escape_xml(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(c),
        }
    }
    out
}

fn write_icon_svg(out: &mut String, kind: IconKind, x: f32, y: f32, w: f32, h: f32, color: Color) {
    let col = hex_color(color);
    let alpha = color.alpha_f32();
    match kind {
        IconKind::Logo => {
            // FastWarp app icon from `assets/icon.svg`, scaled into `(x, y, w, h)`.
            let sx = w / 132.29167;
            let sy = h / 132.29167;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.5},{sy:.5})\"><rect width=\"132.29167\" height=\"132.29167\" ry=\"24.961994\" fill=\"#013dff\"/><path fill=\"#edf1ff\" d=\"M 46.933569 35.023702 C 28.88271 35.023702 22.035864 41.426021 22.035864 58.498755 L 22.035864 95.311495 C 22.035864 96.645303 22.658526 97.267965 23.992334 97.267965 L 33.595882 97.267965 C 34.92969 97.267965 35.551835 96.645303 35.551835 95.311495 L 35.551835 72.63691 L 132.29167 72.63691 L 132.29167 60.810758 L 35.551835 60.810758 L 35.551835 59.47699 C 35.551835 50.140338 38.219692 47.561438 47.378503 47.561438 L 132.29167 47.561438 L 132.29167 35.023702 L 46.933569 35.023702 z\"/></g>"
            );
        }
        IconKind::GreenFlag => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"{col}\" fill-opacity=\"{alpha:.3}\" d=\"M4 3h2v18H4V3zm2 1c4-2 8 2 14-1v10c-6 3-10-1-14 1V4z\"/></g>"
            );
        }
        IconKind::Pause => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><rect x=\"5\" y=\"4\" width=\"5\" height=\"16\" rx=\"1.5\" fill=\"{col}\" fill-opacity=\"{alpha:.3}\"/><rect x=\"14\" y=\"4\" width=\"5\" height=\"16\" rx=\"1.5\" fill=\"{col}\" fill-opacity=\"{alpha:.3}\"/></g>"
            );
        }
        IconKind::Play => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"{col}\" fill-opacity=\"{alpha:.3}\" d=\"M6 4l14 8-14 8V4z\"/></g>"
            );
        }
        IconKind::Stop => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><polygon points=\"8,3 16,3 21,8 21,16 16,21 8,21 3,16 3,8\" fill=\"{col}\" fill-opacity=\"{alpha:.3}\"/></g>"
            );
        }
        IconKind::SoundOn => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"{col}\" fill-opacity=\"{alpha:.3}\" d=\"M3 9h4l5-4v14l-5-4H3V9z\"/><path fill=\"none\" stroke=\"{col}\" stroke-opacity=\"{alpha:.3}\" stroke-width=\"2\" stroke-linecap=\"round\" d=\"M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13\"/></g>"
            );
        }
        IconKind::SoundOff => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"{col}\" fill-opacity=\"{alpha:.3}\" d=\"M3 9h4l5-4v14l-5-4H3V9z\"/><path fill=\"none\" stroke=\"{col}\" stroke-opacity=\"{alpha:.3}\" stroke-width=\"2\" stroke-linecap=\"round\" d=\"M16 9l5 6M21 9l-5 6\"/></g>"
            );
        }
        IconKind::FullscreenEnter => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"none\" stroke=\"{col}\" stroke-opacity=\"{alpha:.3}\" stroke-width=\"2\" stroke-linecap=\"round\" d=\"M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5\"/></g>"
            );
        }
        IconKind::FullscreenExit => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"none\" stroke=\"{col}\" stroke-opacity=\"{alpha:.3}\" stroke-width=\"2\" stroke-linecap=\"round\" d=\"M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5\"/></g>"
            );
        }
        IconKind::Check => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"none\" stroke=\"{col}\" stroke-opacity=\"{alpha:.3}\" stroke-width=\"2.6\" stroke-linecap=\"round\" stroke-linejoin=\"round\" d=\"M4 12.5l5.5 5.5L20 6.5\"/></g>"
            );
        }
        IconKind::OpenFile => {
            let sx = w / 24.0;
            let sy = h / 24.0;
            let _ = write!(
                out,
                "<g transform=\"translate({x:.2},{y:.2}) scale({sx:.4},{sy:.4})\"><path fill=\"{col}\" fill-opacity=\"{alpha:.3}\" d=\"M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z\"/></g>"
            );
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
            (Key::Named(NamedKey::ArrowLeft), Some("ArrowLeft"), Some("left arrow")),
            (Key::Named(NamedKey::ArrowUp), Some("ArrowUp"), Some("up arrow")),
            (Key::Named(NamedKey::ArrowRight), Some("ArrowRight"), Some("right arrow")),
            (Key::Named(NamedKey::ArrowDown), Some("ArrowDown"), Some("down arrow")),
            (Key::Named(NamedKey::Enter), Some("Enter"), Some("enter")),
            (Key::Named(NamedKey::Backspace), Some("Backspace"), Some("backspace")),
            (Key::Named(NamedKey::Delete), Some("Delete"), Some("delete")),
            (Key::Named(NamedKey::Shift), Some("Shift"), Some("shift")),
            (Key::Named(NamedKey::Control), Some("Control"), Some("control")),
            (Key::Named(NamedKey::Escape), Some("Escape"), Some("escape")),
            (Key::Named(NamedKey::PageDown), Some("PageDown"), Some("page down")),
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
            let scratch = dom.as_deref().and_then(dom_key_to_scratch).map(|k| k.to_string());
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
