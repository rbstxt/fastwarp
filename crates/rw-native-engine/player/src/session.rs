//! The scripts' thread: loads `rt.wasm`/`bwc.wasm` once at startup, opens `.sb3` projects on a deep stack,
//! paces frames at fixed due times without spinning, feeds input, and reads visible monitors only when they change.

use crate::overlay::Color;
use crate::picture::Mailbox;
use crate::sound::SoundSystem;
use crate::stage::StageRenderer;
use anyhow::{Context, Result};
use rw_native_engine::engine::{self, Engine, Modules};
use rw_native_engine::host::{self, Hat, Settings, TargetId, at, io};
use rw_native_engine::info::Info;
use rw_native_engine::sb3::ProjectFiles;
use rw_native_engine::values::{Mem, Value, number_bits};
use rw_native_engine::{NativeProject, Options, input, scheduler};
use serde_json::Value as Json;
use std::collections::{HashSet, VecDeque};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// Deep stack matching `bin/fastwarp-run.rs` so recursive custom blocks never overflow.
pub const STACK: usize = engine::WASM_STACK + (4 << 20);

/// Dragging starts once the pointer moves past this many stage units or stays held for this long (matching `replay.rs`).
const DRAG_DISTANCE: f64 = 3.0;
const DRAG_HOLD: Duration = Duration::from_millis(400);

/// Commands sent from the window thread to the scripts' thread.
#[derive(Debug)]
pub enum Command {
    Open(PathBuf),
    GreenFlag,
    Stop,
    SetPaused(bool),
    SetTurbo(bool),
    SetFramerate(f64),
    SetMuted(bool),
    Key {
        name: String,
        down: bool,
    },
    ReleaseAllKeys,
    Mouse {
        x: f64,
        y: f64,
        down: Option<bool>,
        button: u32,
    },
    Wheel {
        dy: f64,
    },
    Answer(String),
    MonitorSlider {
        id: String,
        value: f64,
    },
    MonitorScroll {
        id: String,
        top: usize,
    },
    Quit,
}

/// Active "ask and wait" prompt reported to the overlay.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AskPrompt {
    pub id: u32,
    pub question: String,
    /// True when a visible sprite is already showing the question in a speech bubble.
    pub said: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MonitorMode {
    Normal,
    Large,
    Slider,
    List,
}

/// Current display state of one visible (or tracked) monitor, sent to `ui.rs` only on changes.
#[derive(Clone, Debug, PartialEq)]
pub struct MonitorSnapshot {
    pub id: String,
    pub mode: MonitorMode,
    pub label: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub color: Color,
    pub visible: bool,
    pub value: String,
    pub numeric_value: Option<f64>,
    pub slider_min: f64,
    pub slider_max: f64,
    pub is_discrete: bool,
    /// Visible rows `(1-based index, formatted text)` for list monitors.
    pub list_items: Vec<(usize, String)>,
    pub list_len: u32,
    pub scroll_top: usize,
}

/// Events sent from the scripts' thread back to the window thread.
#[derive(Debug)]
pub enum SessionEvent {
    Loading {
        name: String,
    },
    Loaded {
        name: String,
        width: f64,
        height: f64,
        turbo: bool,
        framerate: f64,
    },
    Error(String),
    Notice(String),
    Ask(Option<AskPrompt>),
    Monitors(Vec<MonitorSnapshot>),
    Paused(bool),
}

/// TurboWarp settings parsed from a Stage `_twconfig_` comment (`engine/web/host/runtime.js`).
#[derive(Clone, Debug, PartialEq)]
pub struct TwConfig {
    pub framerate: f64,
    pub turbo: bool,
    pub hq: bool,
    pub interpolation: bool,
    pub max_clones: f64,
    pub fencing: bool,
    pub misc_limits: bool,
    pub list_limit: bool,
    pub width: f64,
    pub height: f64,
}

impl Default for TwConfig {
    fn default() -> Self {
        Self {
            framerate: 30.0,
            turbo: false,
            hq: false,
            interpolation: false,
            max_clones: 300.0,
            fencing: true,
            misc_limits: true,
            list_limit: false,
            width: 480.0,
            height: 360.0,
        }
    }
}

impl TwConfig {
    /// Step interval in seconds, following `runtime.js`: 0 means 60 fps, >250 clamps to 250, <0 clamps to 1.
    pub fn step_interval(&self) -> Duration {
        framerate_to_interval(self.framerate)
    }

    pub fn effective_framerate(&self) -> f64 {
        effective_framerate(self.framerate)
    }
}

pub fn effective_framerate(fps: f64) -> f64 {
    if !fps.is_finite() {
        return 30.0;
    }
    if fps == 0.0 {
        60.0
    } else if fps < 0.0 {
        1.0
    } else if fps > 250.0 {
        250.0
    } else {
        fps
    }
}

pub fn framerate_to_interval(fps: f64) -> Duration {
    Duration::from_secs_f64(1.0 / effective_framerate(fps))
}

/// Parses TurboWarp's `_twconfig_` Stage comment from `project.json`. Malformed comments are ignored.
pub fn parse_twconfig(project_json: &[u8]) -> TwConfig {
    let mut cfg = TwConfig::default();
    let text = String::from_utf8_lossy(project_json);
    let Ok(root) = serde_json::from_str::<Json>(&text) else {
        return cfg;
    };
    let Some(targets) = root.get("targets").and_then(Json::as_array) else {
        return cfg;
    };
    let stage = targets
        .iter()
        .find(|t| t.get("isStage").and_then(Json::as_bool) == Some(true))
        .or_else(|| targets.first());
    let Some(comments) = stage
        .and_then(|s| s.get("comments"))
        .and_then(Json::as_object)
    else {
        return cfg;
    };
    for comment in comments.values() {
        let Some(body) = comment.get("text").and_then(Json::as_str) else {
            continue;
        };
        if let Some(parsed) = parse_twconfig_comment(body) {
            apply_twconfig_json(&mut cfg, &parsed);
        }
    }
    cfg
}

/// Extracts the JSON object from a comment containing `_twconfig_` (handling TurboWarp's ExtendedJSON `Infinity`).
pub fn parse_twconfig_comment(comment: &str) -> Option<Json> {
    // TurboWarp writes the settings on the line ending with ` // _twconfig_` (or `{...} // _twconfig_`).
    let mut candidate = None;
    for line in comment.lines() {
        if let Some(marker) = line.rfind("_twconfig_") {
            let before = &line[..marker];
            if let Some(open) = before.find('{') {
                if let Some(close) = before.rfind('}') {
                    if open < close {
                        candidate = Some(&before[open..=close]);
                    }
                }
            }
        }
    }
    let slice = candidate.or_else(|| {
        let marker = comment.rfind("_twconfig_")?;
        let before = &comment[..marker];
        let open = before.find('{')?;
        let close = before.rfind('}')?;
        (open < close).then_some(&before[open..=close])
    })?;
    serde_json::from_str::<Json>(slice)
        .or_else(|_| serde_json::from_str::<Json>(&sanitize_extended_json(slice)))
        .ok()
}

/// Replaces TurboWarp's unquoted `Infinity` / `-Infinity` tokens outside strings with finite JSON numbers.
fn sanitize_extended_json(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len() + 16);
    let mut i = 0;
    let mut in_string = false;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            out.push(b as char);
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_string = true;
            out.push('"');
            i += 1;
            continue;
        }
        if input[i..].starts_with("Infinity")
            && !bytes.get(i + 8).is_some_and(u8::is_ascii_alphanumeric)
        {
            out.push_str("1000000000");
            i += 8;
            continue;
        }
        out.push(b as char);
        i += 1;
    }
    out
}

fn apply_twconfig_json(cfg: &mut TwConfig, val: &Json) {
    let Some(obj) = val.as_object() else { return };
    if let Some(n) = json_f64(obj.get("framerate")) {
        cfg.framerate = n;
    }
    if let Some(b) = obj.get("turbo").and_then(Json::as_bool) {
        cfg.turbo = b;
    }
    if let Some(b) = obj.get("hq").and_then(Json::as_bool) {
        cfg.hq = b;
    }
    if let Some(b) = obj.get("interpolation").and_then(Json::as_bool) {
        cfg.interpolation = b;
    }
    if let Some(n) = json_f64(obj.get("width")).filter(|n| *n > 0.0) {
        cfg.width = n;
    }
    if let Some(n) = json_f64(obj.get("height")).filter(|n| *n > 0.0) {
        cfg.height = n;
    }
    if let Some(b) = obj.get("listLimit").and_then(Json::as_bool) {
        cfg.list_limit = b;
    }
    // `maxClones`, `fencing`, and `miscLimits` may appear either at top level or inside `runtimeOptions`.
    for map in [
        Some(obj),
        obj.get("runtimeOptions").and_then(Json::as_object),
    ]
    .into_iter()
    .flatten()
    {
        if let Some(n) = json_f64(map.get("maxClones")) {
            cfg.max_clones = n.max(0.0);
        }
        if let Some(b) = map.get("fencing").and_then(Json::as_bool) {
            cfg.fencing = b;
        }
        if let Some(b) = map.get("miscLimits").and_then(Json::as_bool) {
            cfg.misc_limits = b;
        }
    }
}

fn json_f64(v: Option<&Json>) -> Option<f64> {
    match v? {
        Json::Number(n) => n.as_f64().filter(|x| x.is_finite()),
        Json::String(s) if s.trim() == "Infinity" => Some(1_000_000_000.0),
        Json::String(s) => s.trim().parse::<f64>().ok().filter(|x| x.is_finite()),
        _ => None,
    }
}

/// Fixed due-time frame pacer (testable with a made-up clock).
///
/// Counts each due time from the previous due time so frames do not drift; if a step finishes past the next due time,
/// the schedule advances to `now` instead of trying to catch up with back-to-back frames.
#[derive(Clone, Debug)]
pub struct Pacer {
    interval: Duration,
    due: Duration,
}

impl Pacer {
    pub fn new(interval: Duration, now: Duration) -> Self {
        Self {
            interval: interval.max(Duration::from_micros(100)),
            due: now,
        }
    }

    pub fn due(&self) -> Duration {
        self.due
    }

    pub fn set_interval(&mut self, interval: Duration) {
        self.interval = interval.max(Duration::from_micros(100));
    }

    pub fn reset(&mut self, now: Duration) {
        self.due = now;
    }

    /// Advances to the next due time after a step finishes at `now`, returning how long to sleep.
    pub fn advance(&mut self, now: Duration) -> Duration {
        let next = self.due.saturating_add(self.interval);
        if now >= next {
            self.due = now;
            Duration::ZERO
        } else {
            self.due = next;
            next - now
        }
    }

    /// Remaining wait until the current due time.
    pub fn remaining(&self, now: Duration) -> Duration {
        self.due.saturating_sub(now)
    }
}

/// Condvar-backed command queue so the scripts' thread sleeps with zero spinning and wakes immediately on input.
#[derive(Default)]
struct CommandQueue {
    inner: Mutex<VecDeque<Command>>,
    wake: Condvar,
}

impl CommandQueue {
    fn push(&self, cmd: Command) {
        let mut q = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        q.push_back(cmd);
        self.wake.notify_one();
    }

    fn try_pop(&self) -> Option<Command> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pop_front()
    }

    fn pop_blocking(&self) -> Command {
        let mut q = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        while q.is_empty() {
            q = self.wake.wait(q).unwrap_or_else(|e| e.into_inner());
        }
        q.pop_front().unwrap()
    }

    /// Waits up to `timeout` for a command; returns `None` if the deadline elapsed first.
    fn pop_timeout(&self, timeout: Duration) -> Option<Command> {
        let mut q = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cmd) = q.pop_front() {
            return Some(cmd);
        }
        if timeout.is_zero() {
            return None;
        }
        let deadline = Instant::now() + timeout;
        loop {
            let now = Instant::now();
            if now >= deadline {
                return q.pop_front();
            }
            let (guard, res) = self
                .wake
                .wait_timeout(q, deadline - now)
                .unwrap_or_else(|e| e.into_inner());
            q = guard;
            if let Some(cmd) = q.pop_front() {
                return Some(cmd);
            }
            if res.timed_out() {
                return None;
            }
        }
    }
}

/// Handle held by the window thread to send commands to the scripts' thread.
#[derive(Clone)]
pub struct SessionHandle {
    queue: Arc<CommandQueue>,
}

impl SessionHandle {
    pub fn send(&self, cmd: Command) {
        self.queue.push(cmd);
    }

    pub fn spawn<F>(
        engine_dir: Option<PathBuf>,
        timing: bool,
        default_turbo: bool,
        mailbox: Mailbox,
        on_event: F,
    ) -> Result<(Self, JoinHandle<()>)>
    where
        F: Fn(SessionEvent) + Send + 'static,
    {
        let queue = Arc::new(CommandQueue::default());
        let q = queue.clone();
        let join = std::thread::Builder::new()
            .name("fastwarp-scripts".into())
            .stack_size(STACK)
            .spawn(move || {
                let _timer_guard = HighResTimer::acquire();
                run_session(q, engine_dir, timing, default_turbo, mailbox, on_event);
            })?;
        Ok((Self { queue }, join))
    }
}

/// Raises Windows timer resolution to 1 ms while the session thread lives so frame sleeps stay accurate without spinning.
struct HighResTimer;

impl HighResTimer {
    fn acquire() -> Self {
        #[cfg(windows)]
        unsafe {
            timeBeginPeriod(1);
        }
        Self
    }
}

impl Drop for HighResTimer {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            timeEndPeriod(1);
        }
    }
}

#[cfg(windows)]
#[link(name = "winmm")]
unsafe extern "system" {
    fn timeBeginPeriod(uPeriod: u32) -> u32;
    fn timeEndPeriod(uPeriod: u32) -> u32;
}

/// Accumulated timing stats for `--timing`.
#[derive(Default)]
struct TimingStats {
    engine_ms: f64,
    load_ms: Option<f64>,
    first_frame_ms: Option<f64>,
    open_started: Option<Instant>,
    steps: u64,
    step_sum_ms: f64,
    step_worst_ms: f64,
}

impl TimingStats {
    fn print(&self) {
        let mean = if self.steps > 0 {
            self.step_sum_ms / self.steps as f64
        } else {
            0.0
        };
        let cpu = cpu_time_ms();
        let rss = engine::rss_mb().1;
        eprintln!(
            "{}",
            serde_json::json!({
                "engine_ms": round2(self.engine_ms),
                "load_ms": self.load_ms.map(round2),
                "first_frame_ms": self.first_frame_ms.map(round2),
                "steps": self.steps,
                "mean_step_ms": round3(mean),
                "worst_step_ms": round3(self.step_worst_ms),
                "cpu_ms": cpu.map(round2),
                "rss_peak_mb": rss.map(round2),
            })
        );
    }
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}
fn round3(v: f64) -> f64 {
    (v * 1000.0).round() / 1000.0
}

/// Total process CPU time (user + system) in milliseconds.
fn cpu_time_ms() -> Option<f64> {
    #[cfg(unix)]
    {
        // SAFETY: zeroed `rusage` filled by kernel for `RUSAGE_SELF`.
        let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
        if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) } == 0 {
            let user =
                usage.ru_utime.tv_sec as f64 * 1000.0 + usage.ru_utime.tv_usec as f64 / 1000.0;
            let sys =
                usage.ru_stime.tv_sec as f64 * 1000.0 + usage.ru_stime.tv_usec as f64 / 1000.0;
            return Some(user + sys);
        }
        None
    }
    #[cfg(windows)]
    {
        #[repr(C)]
        #[derive(Default)]
        struct FileTime {
            low: u32,
            high: u32,
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetCurrentProcess() -> isize;
            fn GetProcessTimes(
                process: isize,
                creation: *mut FileTime,
                exit: *mut FileTime,
                kernel: *mut FileTime,
                user: *mut FileTime,
            ) -> i32;
        }
        let (mut c, mut e, mut k, mut u) = (
            FileTime::default(),
            FileTime::default(),
            FileTime::default(),
            FileTime::default(),
        );
        // SAFETY: valid pointers to local FILETIME structs for current process pseudo-handle.
        if unsafe { GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut k, &mut u) } != 0 {
            let to_ms = |ft: FileTime| (((ft.high as u64) << 32) | ft.low as u64) as f64 / 10_000.0;
            return Some(to_ms(k) + to_ms(u));
        }
        None
    }
    #[cfg(not(any(unix, windows)))]
    {
        None
    }
}

/// Draggable sprite mouse tracker, matching `replay.rs` and `scratch-vm`.
#[derive(Default)]
struct MouseDragger {
    press: Option<(f64, f64, Instant)>,
    drag: Option<(TargetId, (f64, f64), (f64, f64))>,
}

impl MouseDragger {
    fn clear(&mut self) {
        self.press = None;
        self.drag = None;
    }

    fn on_mouse(
        &mut self,
        project: &mut NativeProject,
        x: f64,
        y: f64,
        down: Option<bool>,
        button: u32,
    ) -> Result<bool> {
        let mut cx = project.cx();
        input::mouse(&mut cx, x, y, None)?;
        let Some(is_down) = down else {
            if let Some((from_x, from_y, _)) = self.press.filter(|_| self.drag.is_none()) {
                if (x - from_x).hypot(y - from_y) > DRAG_DISTANCE {
                    return Ok(self.grab(&mut cx, x, y));
                }
            } else if let Some((id, from, sprite)) = self.drag
                && let Some(ptr) = cx.data().targets.get(id).map(|t| t.ptr)
            {
                let goto = cx.data().wasm().goto_forced.clone();
                drop(cx);
                goto.call(
                    &mut project.store,
                    (ptr as i32, x - from.0 + sprite.0, y - from.1 + sprite.1),
                )?;
                return Ok(true);
            }
            return Ok(false);
        };
        if is_down && button == 0 {
            self.press = Some((x, y, Instant::now()));
        }
        let (half_w, half_h) = (cx.data().width / 2.0, cx.data().height / 2.0);
        let changed = input::button(&mut cx, is_down);
        let mut woke = false;
        if changed && self.drag.is_none() && x.abs() < half_w && y.abs() < half_h {
            input::click(&mut cx, is_down)?;
            woke = true;
        }
        if !is_down {
            self.press = None;
            if let Some((id, ..)) = self.drag.take() {
                input::set_dragging(&mut cx, id, false);
                woke = true;
            }
        }
        Ok(woke)
    }

    fn grab(&mut self, cx: &mut host::Cx, x: f64, y: f64) -> bool {
        self.press = None;
        if let Some(id) = input::grab(cx) {
            self.drag = Some((
                id,
                (x, y),
                (host::f64_of(cx, id, at::X), host::f64_of(cx, id, at::Y)),
            ));
            true
        } else {
            false
        }
    }

    fn check_hold(&mut self, project: &mut NativeProject, now: Instant) -> bool {
        if let Some((x, y, since)) = self.press.filter(|_| self.drag.is_none())
            && now.duration_since(since) >= DRAG_HOLD
        {
            let mut cx = project.cx();
            return self.grab(&mut cx, x, y);
        }
        false
    }

    /// If a button press is waiting for the 400 ms drag-hold threshold, returns how much time remains.
    fn hold_remaining(&self, now: Instant) -> Option<Duration> {
        let (_, _, since) = self.press.filter(|_| self.drag.is_none())?;
        Some(DRAG_HOLD.saturating_sub(now.duration_since(since)))
    }
}

/// Source in wasm memory for a Scratch monitor.
#[derive(Clone, Debug)]
enum MonitorSource {
    Variable(u32),
    List(u32),
    Builtin {
        target: Option<u32>,
        kind: BuiltinMonitor,
    },
}

#[derive(Clone, Copy, Debug)]
enum BuiltinMonitor {
    X,
    Y,
    Direction,
    Size,
    Volume,
    CostumeNumber,
    CostumeName,
    BackdropNumber,
    BackdropName,
    Timer,
    Answer,
    Loudness,
}

struct TrackedMonitor {
    snapshot: MonitorSnapshot,
    source: MonitorSource,
    /// Number of rows currently visible in a list monitor.
    visible_rows: usize,
    last_bits: Option<u64>,
    last_list_sig: Option<(u32, usize, Vec<u64>)>,
}

/// Tracks all monitors for the active project and only reads/emits updates when visible values change.
#[derive(Default)]
pub struct MonitorTracker {
    monitors: Vec<TrackedMonitor>,
}

impl MonitorTracker {
    pub fn from_info(info_json: &[u8]) -> Self {
        let Ok(info) = serde_json::from_slice::<Json>(info_json)
            .or_else(|_| serde_json::from_str::<Json>(&String::from_utf8_lossy(info_json)))
        else {
            return Self::default();
        };
        let targets = info
            .get("targets")
            .and_then(Json::as_array)
            .map_or(&[][..], Vec::as_slice);
        let raw_monitors = info
            .get("monitors")
            .and_then(Json::as_array)
            .map_or(&[][..], Vec::as_slice);
        let mut monitors = Vec::new();
        for m in raw_monitors {
            if let Some(tracked) = build_tracked_monitor(m, targets) {
                monitors.push(tracked);
            }
        }
        Self { monitors }
    }

    pub fn has_visible_timer(&self) -> bool {
        self.monitors.iter().any(|m| {
            m.snapshot.visible
                && matches!(
                    m.source,
                    MonitorSource::Builtin {
                        kind: BuiltinMonitor::Timer,
                        ..
                    }
                )
        })
    }

    pub fn set_scroll(&mut self, id: &str, top: usize) -> bool {
        if let Some(m) = self
            .monitors
            .iter_mut()
            .find(|m| m.snapshot.id == id && m.snapshot.mode == MonitorMode::List)
        {
            let max_top = (m.snapshot.list_len as usize).saturating_sub(1);
            let clamped = top.min(max_top);
            if m.snapshot.scroll_top != clamped {
                m.snapshot.scroll_top = clamped;
                m.last_list_sig = None;
                return true;
            }
        }
        false
    }

    pub fn write_slider(&mut self, project: &mut NativeProject, id: &str, raw_value: f64) -> bool {
        let Some(m) = self
            .monitors
            .iter_mut()
            .find(|m| m.snapshot.id == id && m.snapshot.mode == MonitorMode::Slider)
        else {
            return false;
        };
        let MonitorSource::Variable(addr) = m.source else {
            return false;
        };
        let mut v = raw_value.clamp(m.snapshot.slider_min, m.snapshot.slider_max);
        if m.snapshot.is_discrete {
            v = v.round();
        }
        host::mem_mut(&mut project.cx()).set_u64(addr, number_bits(v));
        m.last_bits = None;
        true
    }

    /// Reads visible monitors from engine memory and returns a fresh snapshot list only if anything changed.
    pub fn sync(
        &mut self,
        project: &mut NativeProject,
        force: bool,
    ) -> Option<Vec<MonitorSnapshot>> {
        let mut changed = force;
        for (id, vis) in project.store.data_mut().take_monitor_changes() {
            if let Some(m) = self.monitors.iter_mut().find(|m| m.snapshot.id == id) {
                if m.snapshot.visible != vis {
                    m.snapshot.visible = vis;
                    changed = true;
                }
            }
        }
        let mem = project.mem();
        let host = project.store.data();
        for m in &mut self.monitors {
            if !m.snapshot.visible {
                continue;
            }
            match &m.source {
                MonitorSource::Variable(addr) => {
                    let bits = mem.u64(*addr);
                    if !force && m.last_bits == Some(bits) {
                        continue;
                    }
                    let (formatted, numeric) = format_mem_value(&mem, bits);
                    m.last_bits = Some(bits);
                    if m.snapshot.value != formatted || m.snapshot.numeric_value != numeric {
                        m.snapshot.value = formatted;
                        m.snapshot.numeric_value = numeric;
                        changed = true;
                    }
                }
                MonitorSource::List(addr) => {
                    let (data, len, _, _) = mem.list(*addr);
                    let max_top = (len as usize).saturating_sub(1);
                    let top = m.snapshot.scroll_top.min(max_top);
                    let count = (len as usize).saturating_sub(top).min(m.visible_rows);
                    let mut sig_bits = Vec::with_capacity(count);
                    for i in 0..count {
                        sig_bits.push(mem.u64(data + (top + i) as u32 * 8));
                    }
                    let sig = (len, top, sig_bits);
                    if !force && m.last_list_sig.as_ref() == Some(&sig) {
                        continue;
                    }
                    let items: Vec<(usize, String)> = sig
                        .2
                        .iter()
                        .enumerate()
                        .map(|(i, &bits)| (top + i + 1, format_mem_value(&mem, bits).0))
                        .collect();
                    m.snapshot.list_len = len;
                    m.snapshot.scroll_top = top;
                    m.snapshot.list_items = items;
                    m.last_list_sig = Some(sig);
                    changed = true;
                }
                MonitorSource::Builtin { target, kind } => {
                    let (formatted, numeric) = read_builtin(&mem, host, *target, *kind);
                    if m.snapshot.value != formatted || m.snapshot.numeric_value != numeric {
                        m.snapshot.value = formatted;
                        m.snapshot.numeric_value = numeric;
                        changed = true;
                    }
                }
            }
        }
        changed.then(|| self.monitors.iter().map(|m| m.snapshot.clone()).collect())
    }
}

fn build_tracked_monitor(m: &Json, targets: &[Json]) -> Option<TrackedMonitor> {
    let id = m.get("id")?.as_str()?.to_owned();
    let opcode = m.get("opcode").and_then(Json::as_str).unwrap_or("");
    let sprite_name = m
        .get("spriteName")
        .and_then(Json::as_str)
        .filter(|s| !s.is_empty());
    let mode_str = m.get("mode").and_then(Json::as_str).unwrap_or("default");
    let is_list = mode_str == "list" || opcode == "data_listcontents";
    let mode = if is_list {
        MonitorMode::List
    } else {
        match mode_str {
            "large" => MonitorMode::Large,
            "slider" => MonitorMode::Slider,
            _ => MonitorMode::Normal,
        }
    };
    let params = m.get("params").and_then(Json::as_object);
    let target_json = match sprite_name {
        None => targets
            .iter()
            .find(|t| t.get("isStage").and_then(Json::as_bool) == Some(true))
            .or_else(|| targets.first()),
        Some(name) => targets.iter().find(|t| {
            t.get("isStage").and_then(Json::as_bool) != Some(true)
                && t.get("name").and_then(Json::as_str) == Some(name)
        }),
    }?;
    let target_ptr = target_json
        .get("ptr")
        .and_then(Json::as_u64)
        .map(|p| p as u32);

    let (source, raw_label) = if is_list {
        let param_name = params
            .and_then(|p| p.get("LIST"))
            .and_then(Json::as_str)
            .unwrap_or("");
        let lists = target_json.get("lists").and_then(Json::as_array)?;
        let entry = lists
            .iter()
            .find(|l| l.get("id").and_then(Json::as_str) == Some(id.as_str()))
            .or_else(|| {
                lists
                    .iter()
                    .find(|l| l.get("name").and_then(Json::as_str) == Some(param_name))
            })?;
        let addr = entry.get("addr")?.as_u64()? as u32;
        let name = entry
            .get("name")
            .and_then(Json::as_str)
            .unwrap_or(param_name)
            .to_owned();
        (MonitorSource::List(addr), name)
    } else if opcode == "data_variable" {
        let param_name = params
            .and_then(|p| p.get("VARIABLE").or_else(|| p.get("var")))
            .and_then(Json::as_str)
            .unwrap_or("");
        let vars = target_json.get("variables").and_then(Json::as_array)?;
        let entry = vars
            .iter()
            .find(|v| v.get("id").and_then(Json::as_str) == Some(id.as_str()))
            .or_else(|| {
                vars.iter()
                    .find(|v| v.get("name").and_then(Json::as_str) == Some(param_name))
            })?;
        let addr = entry.get("addr")?.as_u64()? as u32;
        let name = entry
            .get("name")
            .and_then(Json::as_str)
            .unwrap_or(param_name)
            .to_owned();
        (MonitorSource::Variable(addr), name)
    } else {
        let (kind, name) = match opcode {
            "motion_xposition" => (BuiltinMonitor::X, "x position"),
            "motion_yposition" => (BuiltinMonitor::Y, "y position"),
            "motion_direction" => (BuiltinMonitor::Direction, "direction"),
            "looks_size" => (BuiltinMonitor::Size, "size"),
            "sound_volume" => (BuiltinMonitor::Volume, "volume"),
            "looks_costumenumbername" => {
                let by_name = params
                    .and_then(|p| p.get("NUMBER_NAME"))
                    .and_then(Json::as_str)
                    == Some("name");
                if by_name {
                    (BuiltinMonitor::CostumeName, "costume name")
                } else {
                    (BuiltinMonitor::CostumeNumber, "costume number")
                }
            }
            "looks_backdropnumbername" => {
                let by_name = params
                    .and_then(|p| p.get("NUMBER_NAME"))
                    .and_then(Json::as_str)
                    == Some("name");
                if by_name {
                    (BuiltinMonitor::BackdropName, "backdrop name")
                } else {
                    (BuiltinMonitor::BackdropNumber, "backdrop number")
                }
            }
            "sensing_timer" => (BuiltinMonitor::Timer, "timer"),
            "sensing_answer" => (BuiltinMonitor::Answer, "answer"),
            "sensing_loudness" => (BuiltinMonitor::Loudness, "loudness"),
            _ => return None,
        };
        (
            MonitorSource::Builtin {
                target: target_ptr,
                kind,
            },
            name.to_owned(),
        )
    };

    let label = match sprite_name {
        Some(s) if !raw_label.is_empty() => format!("{s}: {raw_label}"),
        _ => raw_label,
    };
    let width = json_f64(m.get("width")).unwrap_or(0.0) as f32;
    let height = json_f64(m.get("height")).unwrap_or(0.0) as f32;
    let list_h = if height > 0.0 { height } else { 200.0 };
    let visible_rows = (((list_h - 40.0).max(20.0)) / 18.0).ceil() as usize + 1;
    let color = monitor_color(opcode, m.get("color").and_then(Json::as_str));

    Some(TrackedMonitor {
        snapshot: MonitorSnapshot {
            id,
            mode,
            label,
            x: json_f64(m.get("x")).unwrap_or(0.0) as f32,
            y: json_f64(m.get("y")).unwrap_or(0.0) as f32,
            width,
            height,
            color,
            visible: m.get("visible").and_then(Json::as_bool).unwrap_or(false),
            value: String::new(),
            numeric_value: None,
            slider_min: json_f64(m.get("sliderMin")).unwrap_or(0.0),
            slider_max: json_f64(m.get("sliderMax")).unwrap_or(100.0),
            is_discrete: m.get("isDiscrete").and_then(Json::as_bool).unwrap_or(true),
            list_items: Vec::new(),
            list_len: 0,
            scroll_top: 0,
        },
        source,
        visible_rows,
        last_bits: None,
        last_list_sig: None,
    })
}

/// Scratch 3 monitor badge color by opcode, or explicit hex `#RRGGBB` when present in `project.json`.
pub fn monitor_color(opcode: &str, custom: Option<&str>) -> Color {
    if let Some(hex) = custom
        .and_then(|s| s.strip_prefix('#'))
        .and_then(|h| u32::from_str_radix(h, 16).ok())
    {
        return Color::hex(hex);
    }
    if opcode == "data_listcontents" {
        Color::hex(0xFF661A)
    } else if opcode.starts_with("data_") {
        Color::hex(0xFF8C1A)
    } else if opcode.starts_with("motion_") {
        Color::hex(0x4C97FF)
    } else if opcode.starts_with("looks_") {
        Color::hex(0x9966FF)
    } else if opcode.starts_with("sound_") {
        Color::hex(0xCF63CF)
    } else if opcode.starts_with("sensing_") {
        Color::hex(0x5CB1D6)
    } else {
        Color::hex(0x0FBD8C)
    }
}

/// Formats a NaN-boxed Scratch value for display in a monitor, matching `engine/web/host/monitors.js`.
pub fn format_mem_value(mem: &Mem<'_>, bits: u64) -> (String, Option<f64>) {
    match Value::from_bits(bits) {
        Value::Number(n) => (format_monitor_number(n), n.is_finite().then_some(n)),
        Value::Bool(b) => (b.to_string(), None),
        Value::Str(ptr) => {
            let s = mem.string(ptr);
            let num = s.trim().parse::<f64>().ok().filter(|n| n.is_finite());
            (s, num)
        }
    }
}

/// Formats a floating-point value for a monitor: integers stay exact, floats round to 6 decimals.
pub fn format_monitor_number(n: f64) -> String {
    if !n.is_finite() {
        return if n.is_nan() {
            "NaN"
        } else if n > 0.0 {
            "Infinity"
        } else {
            "-Infinity"
        }
        .to_owned();
    }
    if n == 0.0 {
        return "0".to_owned();
    }
    if n.fract() == 0.0 && n.abs() < 1e15 {
        return format!("{:.0}", n);
    }
    let rounded = (n * 1e6).round() / 1e6;
    if rounded == 0.0 {
        "0".to_owned()
    } else {
        format!("{rounded}")
    }
}

fn read_builtin(
    mem: &Mem<'_>,
    host: &host::Host,
    target_ptr: Option<u32>,
    kind: BuiltinMonitor,
) -> (String, Option<f64>) {
    let ptr = target_ptr.unwrap_or(0);
    let num = |n: f64| (format_monitor_number(n), n.is_finite().then_some(n));
    match kind {
        BuiltinMonitor::X => num(mem.f64(ptr + at::X)),
        BuiltinMonitor::Y => num(mem.f64(ptr + at::Y)),
        BuiltinMonitor::Direction => num(mem.f64(ptr + at::DIRECTION)),
        BuiltinMonitor::Size => num(mem.f64(ptr + at::SIZE)),
        BuiltinMonitor::Volume => num(mem.f64(ptr + at::VOLUME)),
        BuiltinMonitor::CostumeNumber => num(mem.i32(ptr + at::COSTUME) as f64 + 1.0),
        BuiltinMonitor::CostumeName => {
            let sprite = mem.u32(ptr + at::SPRITE) as usize;
            let idx = mem.i32(ptr + at::COSTUME) as usize;
            let name = host
                .sprites
                .get(sprite)
                .and_then(|s| s.costumes.get(idx).or_else(|| s.costumes.first()))
                .cloned()
                .unwrap_or_default();
            (name, None)
        }
        BuiltinMonitor::BackdropNumber => {
            let stage_ptr = host.targets.get(host.stage).map_or(0, |t| t.ptr);
            num(mem.i32(stage_ptr + at::COSTUME) as f64 + 1.0)
        }
        BuiltinMonitor::BackdropName => {
            let stage = host.targets.get(host.stage);
            let name = stage
                .and_then(|t| {
                    let idx = mem.i32(t.ptr + at::COSTUME) as usize;
                    host.sprites
                        .get(t.sprite as usize)?
                        .costumes
                        .get(idx)
                        .or_else(|| host.sprites[t.sprite as usize].costumes.first())
                })
                .cloned()
                .unwrap_or_default();
            (name, None)
        }
        BuiltinMonitor::Timer => num(((host.now() - host.timer_start) / 1000.0).max(0.0)),
        BuiltinMonitor::Answer => format_mem_value(mem, mem.u64(host.io + io::ANSWER)),
        BuiltinMonitor::Loudness => num(-1.0),
    }
}

struct ActiveProject {
    project: NativeProject,
    /// Its own output, so that no sound of the last project reaches the next one.
    sound: SoundSystem,
    monitors: MonitorTracker,
    dragger: MouseDragger,
    pressed_keys: HashSet<String>,
    last_ask_id: Option<u32>,
    seen_errors: usize,
    paused: bool,
    /// The time of the project's clock at which it was paused.
    paused_at: f64,
    has_edge_hats: bool,
    pacer: Pacer,
    needs_step: bool,
}

impl ActiveProject {
    fn is_idle(&self) -> bool {
        !self.needs_step
            && self.project.threads() == 0
            && !self.has_edge_hats
            && !self.project.store.data().has_pending_unsay()
            && !self.monitors.has_visible_timer()
            && self.dragger.press.is_none()
    }
}

fn run_session<F>(
    queue: Arc<CommandQueue>,
    engine_dir: Option<PathBuf>,
    timing: bool,
    default_turbo: bool,
    mailbox: Mailbox,
    on_event: F,
) where
    F: Fn(SessionEvent) + Send + 'static,
{
    let origin = Instant::now();
    let mut stats = TimingStats::default();
    let mut muted = false;

    // Preload engine and modules while the window/file dialog is opening so the first project starts immediately.
    let loaded_engine = init_engine(engine_dir.as_deref());
    stats.engine_ms = origin.elapsed().as_secs_f64() * 1000.0;
    let mut engine_pair: Option<(Engine, Modules)> = match loaded_engine {
        Ok(pair) => Some(pair),
        Err(err) => {
            on_event(SessionEvent::Error(format!("{err:#}")));
            None
        }
    };

    let mut active: Option<ActiveProject> = None;

    loop {
        // Decide whether to block indefinitely or wait until the next frame due time.
        let cmd = match &active {
            None => Some(queue.pop_blocking()),
            Some(a) if a.paused => Some(queue.pop_blocking()),
            Some(a) if a.is_idle() => Some(queue.pop_blocking()),
            Some(a) => {
                let now = origin.elapsed();
                let mut wait = a.pacer.remaining(now);
                if let Some(hold) = a.dragger.hold_remaining(Instant::now()) {
                    wait = wait.min(hold);
                }
                queue.pop_timeout(wait)
            }
        };

        // Drain the received command and any immediately queued ones before stepping.
        let mut quit = false;
        let mut next_cmd = cmd;
        while let Some(c) = next_cmd {
            match c {
                Command::Quit => {
                    quit = true;
                    break;
                }
                Command::SetMuted(on) => {
                    muted = on;
                    if let Some(a) = &active {
                        a.sound.control().set_muted(muted);
                    }
                }
                Command::Open(path) => {
                    active = None;
                    let name = display_name(&path);
                    on_event(SessionEvent::Loading { name: name.clone() });
                    stats.open_started = Some(Instant::now());
                    stats.load_ms = None;
                    stats.first_frame_ms = None;
                    stats.steps = 0;
                    stats.step_sum_ms = 0.0;
                    stats.step_worst_ms = 0.0;
                    if engine_pair.is_none() {
                        match init_engine(engine_dir.as_deref()) {
                            Ok(pair) => engine_pair = Some(pair),
                            Err(err) => {
                                on_event(SessionEvent::Error(format!("{err:#}")));
                                next_cmd = queue.try_pop();
                                continue;
                            }
                        }
                    }
                    let (eng, mods) = engine_pair.as_ref().unwrap();
                    let opened = catch_unwind(AssertUnwindSafe(|| {
                        open_project(
                            eng,
                            mods,
                            &path,
                            default_turbo,
                            muted,
                            &mailbox,
                            origin.elapsed(),
                        )
                    }));
                    match opened {
                        Ok(Ok((mut loaded, cfg))) => {
                            if let Some(t0) = stats.open_started {
                                stats.load_ms = Some(t0.elapsed().as_secs_f64() * 1000.0);
                            }
                            on_event(SessionEvent::Loaded {
                                name,
                                width: cfg.width,
                                height: cfg.height,
                                turbo: loaded.project.store.data().turbo,
                                framerate: cfg.effective_framerate(),
                            });
                            if let Some(snaps) = loaded.monitors.sync(&mut loaded.project, true) {
                                on_event(SessionEvent::Monitors(snaps));
                            }
                            sync_ask(&mut loaded, &on_event);
                            active = Some(loaded);
                        }
                        Ok(Err(err)) => on_event(SessionEvent::Error(format!("{err:#}"))),
                        Err(panic) => on_event(SessionEvent::Error(format!(
                            "Project crashed while loading: {}",
                            panic_message(panic)
                        ))),
                    }
                }
                other => {
                    if let Some(a) = active.as_mut() {
                        let res = catch_unwind(AssertUnwindSafe(|| {
                            handle_project_command(a, other, origin.elapsed(), &on_event)
                        }));
                        match res {
                            Ok(Ok(())) => {}
                            Ok(Err(err)) => on_event(SessionEvent::Notice(format!("{err:#}"))),
                            Err(panic) => {
                                active = None;
                                on_event(SessionEvent::Ask(None));
                                on_event(SessionEvent::Error(format!(
                                    "Project crashed: {}",
                                    panic_message(panic)
                                )));
                            }
                        }
                    }
                }
            }
            next_cmd = queue.try_pop();
        }
        if quit {
            break;
        }

        // Step the active project if running and due (or woken by an input event).
        if let Some(a) = active.as_mut() {
            if a.paused {
                continue;
            }
            let now_inst = Instant::now();
            if a.dragger.check_hold(&mut a.project, now_inst) {
                a.needs_step = true;
            }
            let now = origin.elapsed();
            if a.is_idle() {
                continue;
            }
            // Input wakes a project that rests, but never makes one that runs go faster.
            if !a.pacer.remaining(now).is_zero() {
                continue;
            }
            if now > a.pacer.due() + a.pacer.interval {
                a.pacer.reset(now);
            }
            a.needs_step = false;
            let step_start = Instant::now();
            let res = catch_unwind(AssertUnwindSafe(|| a.project.step()));
            match res {
                Ok(Ok(())) => {
                    let step_ms = step_start.elapsed().as_secs_f64() * 1000.0;
                    stats.steps += 1;
                    if stats.steps == 1 {
                        if let Some(t0) = stats.open_started {
                            stats.first_frame_ms = Some(t0.elapsed().as_secs_f64() * 1000.0);
                        }
                    } else {
                        stats.step_sum_ms += step_ms;
                        stats.step_worst_ms = stats.step_worst_ms.max(step_ms);
                    }
                    if let Some(snaps) = a.monitors.sync(&mut a.project, false) {
                        on_event(SessionEvent::Monitors(snaps));
                    }
                    sync_ask(a, &on_event);
                    forward_runtime_errors(a, &on_event);
                    a.pacer.advance(origin.elapsed());
                }
                Ok(Err(err)) => {
                    active = None;
                    on_event(SessionEvent::Ask(None));
                    on_event(SessionEvent::Error(format!("{err:#}")));
                }
                Err(panic) => {
                    active = None;
                    on_event(SessionEvent::Ask(None));
                    on_event(SessionEvent::Error(format!(
                        "Project crashed: {}",
                        panic_message(panic)
                    )));
                }
            }
        }
    }

    if timing {
        stats.print();
    }
}

fn init_engine(engine_dir: Option<&Path>) -> Result<(Engine, Modules)> {
    let eng = engine::engine().context("failed to initialize engine")?;
    let mods = engine::modules(&eng, engine_dir)?;
    Ok((eng, mods))
}

fn open_project(
    eng: &Engine,
    mods: &Modules,
    path: &Path,
    default_turbo: bool,
    muted: bool,
    mailbox: &Mailbox,
    now: Duration,
) -> Result<(ActiveProject, TwConfig)> {
    let mut files = ProjectFiles::open(path)?;
    let json = files.take_project_json();
    let cfg = parse_twconfig(&json);
    let files = Arc::new(files);
    let modules = Modules {
        rt: mods.rt.clone(),
        bwc: mods.bwc.clone(),
    };
    let options = Options {
        settings: Settings {
            turbo: cfg.turbo || default_turbo,
            ..Settings::default()
        },
        ..Options::default()
    };
    let mut renderer = StageRenderer::new(mailbox.clone());
    renderer.set_high_quality(cfg.hq);
    let mut project =
        NativeProject::load_once(eng, modules, json, &options, &files, Box::new(renderer))?;
    // Ensure `_twconfig_` settings from `project.json` take effect consistently.
    apply_twconfig_to_project(&mut project, &cfg, default_turbo);
    let monitors = MonitorTracker::from_info(&project.info);
    let mut sound = SoundSystem::new();
    sound.control().set_muted(muted);
    sound.load_project(
        &Info::parse(&project.info)?,
        Arc::new(move |name| files.asset(name).map(|bytes| bytes.into_owned())),
        &[],
    );
    project
        .store
        .data_mut()
        .audio
        .set_speaker(sound.take_speaker());
    project.green_flag()?;
    engine::trim();
    let has_edge_hats = project.store.data().hat(Hat::Touching).is_some()
        || project.store.data().hat(Hat::Greater).is_some();
    let interval = cfg.step_interval();
    Ok((
        ActiveProject {
            project,
            sound,
            monitors,
            dragger: MouseDragger::default(),
            pressed_keys: HashSet::new(),
            last_ask_id: None,
            seen_errors: 0,
            paused: false,
            paused_at: 0.0,
            has_edge_hats,
            pacer: Pacer::new(interval, now),
            needs_step: true,
        },
        cfg,
    ))
}

fn apply_twconfig_to_project(project: &mut NativeProject, cfg: &TwConfig, default_turbo: bool) {
    let turbo = cfg.turbo || default_turbo;
    let step_ms = 1000.0 / cfg.effective_framerate();
    {
        let h = project.store.data_mut();
        h.width = cfg.width;
        h.height = cfg.height;
        h.step_ms = step_ms;
        h.turbo = turbo;
    }
    let io_ptr = project.store.data().io;
    let mut cx = project.cx();
    let mut m = host::mem_mut(&mut cx);
    m.set_f64(io_ptr + io::STAGE_WIDTH, cfg.width);
    m.set_f64(io_ptr + io::STAGE_HEIGHT, cfg.height);
    m.set_i32(io_ptr + io::FENCING, cfg.fencing as i32);
    m.set_i32(io_ptr + io::MISC_LIMITS, cfg.misc_limits as i32);
    m.set_i32(io_ptr + io::HQ_PEN, cfg.hq as i32);
    m.set_i32(io_ptr + io::TURBO, turbo as i32);
}

fn handle_project_command<F>(
    a: &mut ActiveProject,
    cmd: Command,
    now: Duration,
    on_event: &F,
) -> Result<()>
where
    F: Fn(SessionEvent),
{
    match cmd {
        Command::GreenFlag => {
            a.sound.control().stop_all();
            a.dragger.clear();
            set_paused(a, false, now, on_event);
            a.project.green_flag()?;
            a.pacer.reset(now);
            a.needs_step = true;
            sync_ask(a, on_event);
            if let Some(snaps) = a.monitors.sync(&mut a.project, true) {
                on_event(SessionEvent::Monitors(snaps));
            }
        }
        Command::Stop => {
            a.sound.control().stop_all();
            a.dragger.clear();
            set_paused(a, false, now, on_event);
            host::stop_all(&mut a.project.cx())?;
            a.needs_step = true;
            sync_ask(a, on_event);
        }
        Command::SetPaused(paused) => {
            set_paused(a, paused, now, on_event);
        }
        Command::SetTurbo(turbo) => {
            a.project.store.data_mut().turbo = turbo;
            let io_ptr = a.project.store.data().io;
            host::mem_mut(&mut a.project.cx()).set_i32(io_ptr + io::TURBO, turbo as i32);
        }
        Command::SetFramerate(fps) => {
            let effective = effective_framerate(fps);
            a.project.store.data_mut().step_ms = 1000.0 / effective;
            a.pacer
                .set_interval(Duration::from_secs_f64(1.0 / effective));
        }
        Command::Key { name, down } => {
            if down {
                a.pressed_keys.insert(name.clone());
            } else {
                a.pressed_keys.remove(&name);
            }
            input::key(&mut a.project.cx(), &name, down)?;
            if down {
                a.needs_step = true;
            }
        }
        Command::ReleaseAllKeys => {
            let keys: Vec<String> = a.pressed_keys.drain().collect();
            for key in keys {
                input::key(&mut a.project.cx(), &key, false)?;
            }
        }
        Command::Mouse { x, y, down, button } => {
            if a.dragger.on_mouse(&mut a.project, x, y, down, button)? {
                a.needs_step = true;
            }
        }
        Command::Wheel { dy } if dy != 0.0 => {
            let mut cx = a.project.cx();
            let key = if dy < 0.0 { "up arrow" } else { "down arrow" };
            if let Some(starts) = cx.data().hat_named(Hat::Key, key) {
                scheduler::start(&mut cx, starts, None, None)?;
                a.needs_step = true;
            }
        }
        Command::Wheel { .. } => {}
        Command::Answer(text) => {
            host::answer(&mut a.project.cx(), &text)?;
            a.needs_step = true;
            sync_ask(a, on_event);
        }
        Command::MonitorSlider { id, value } => {
            if a.monitors.write_slider(&mut a.project, &id, value) {
                if let Some(snaps) = a.monitors.sync(&mut a.project, false) {
                    on_event(SessionEvent::Monitors(snaps));
                }
            }
        }
        Command::MonitorScroll { id, top } => {
            if a.monitors.set_scroll(&id, top) {
                if let Some(snaps) = a.monitors.sync(&mut a.project, false) {
                    on_event(SessionEvent::Monitors(snaps));
                }
            }
        }
        Command::Open(_) | Command::SetMuted(_) | Command::Quit => {}
    }
    Ok(())
}

fn set_paused<F: Fn(SessionEvent)>(
    a: &mut ActiveProject,
    paused: bool,
    now: Duration,
    on_event: &F,
) {
    if a.paused == paused {
        return;
    }
    a.paused = paused;
    a.sound.control().set_paused(paused);
    let host = a.project.store.data_mut();
    if paused {
        a.paused_at = host.now();
    } else {
        // The timer block goes on where it stood.
        host.timer_start += host.now() - a.paused_at;
        a.pacer.reset(now);
    }
    on_event(SessionEvent::Paused(paused));
}

fn sync_ask<F: Fn(SessionEvent)>(a: &mut ActiveProject, on_event: &F) {
    let current = a.project.store.data().question().map(|q| AskPrompt {
        id: q.id,
        question: q.question.clone(),
        said: q.said,
    });
    let id = current.as_ref().map(|q| q.id);
    if id != a.last_ask_id {
        a.last_ask_id = id;
        on_event(SessionEvent::Ask(current));
    }
}

fn forward_runtime_errors<F: Fn(SessionEvent)>(a: &mut ActiveProject, on_event: &F) {
    let errors = &a.project.store.data().errors;
    while a.seen_errors < errors.len() {
        on_event(SessionEvent::Notice(errors[a.seen_errors].clone()));
        a.seen_errors += 1;
    }
}

fn display_name(path: &Path) -> String {
    path.file_stem()
        .or_else(|| path.file_name())
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.display().to_string())
}

fn panic_message(payload: Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_owned()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic".to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rw_native_engine::values::{bool_bits, string_bits};

    #[test]
    fn pacer_keeps_fixed_due_times_and_does_not_catch_up() {
        let dt = Duration::from_millis(33);
        let mut pacer = Pacer::new(dt, Duration::ZERO);
        // Step finishes early at 5 ms -> next due is 33 ms, sleep is 28 ms.
        assert_eq!(
            pacer.advance(Duration::from_millis(5)),
            Duration::from_millis(28)
        );
        assert_eq!(pacer.due(), Duration::from_millis(33));
        // Step runs slightly late at 38 ms -> next due stays on the 66 ms grid, sleep 28 ms.
        assert_eq!(
            pacer.advance(Duration::from_millis(38)),
            Duration::from_millis(28)
        );
        assert_eq!(pacer.due(), Duration::from_millis(66));
        // Heavy frame takes 120 ms, finishing at 186 ms (past 99 ms) -> snaps to 186 ms with zero catch-up.
        assert_eq!(pacer.advance(Duration::from_millis(186)), Duration::ZERO);
        assert_eq!(pacer.due(), Duration::from_millis(186));
        // Following fast frame returns to fixed spacing from 186 ms.
        assert_eq!(
            pacer.advance(Duration::from_millis(190)),
            Duration::from_millis(29)
        );
        assert_eq!(pacer.due(), Duration::from_millis(219));
    }

    #[test]
    fn twconfig_parses_stage_comment_and_runtime_options() {
        let project = br#"{
            "targets": [
                {
                    "isStage": true,
                    "comments": {
                        "c1": { "text": "Configuration for TurboWarp:\n{\"framerate\":60,\"turbo\":true,\"hq\":true,\"width\":640,\"height\":360,\"runtimeOptions\":{\"maxClones\":Infinity,\"fencing\":false,\"miscLimits\":false}} // _twconfig_" }
                    }
                },
                {
                    "isStage": false,
                    "comments": {
                        "c2": { "text": "{\"framerate\":10} // _twconfig_" }
                    }
                }
            ]
        }"#;
        let cfg = parse_twconfig(project);
        assert_eq!(cfg.framerate, 60.0);
        assert!(cfg.turbo);
        assert!(cfg.hq);
        assert_eq!((cfg.width, cfg.height), (640.0, 360.0));
        assert!(!cfg.fencing);
        assert!(!cfg.misc_limits);
        assert!(cfg.max_clones >= 1_000_000.0);
        assert_eq!(cfg.effective_framerate(), 60.0);
    }

    #[test]
    fn twconfig_ignores_malformed_json_and_clamps_framerate() {
        let broken = br#"{"targets":[{"isStage":true,"comments":{"c":{"text":"{not valid json // _twconfig_"}}}]}"#;
        assert_eq!(parse_twconfig(broken), TwConfig::default());
        assert_eq!(effective_framerate(0.0), 60.0);
        assert_eq!(effective_framerate(-5.0), 1.0);
        assert_eq!(effective_framerate(500.0), 250.0);
    }

    #[test]
    fn monitor_value_formatting_and_memory_reading() {
        // Build a tiny synthetic linear memory containing a number, bool, and UTF-16 string.
        let mut buf = vec![0u8; 256];
        // String object at offset 64: len=3 at +0, flags=0 at +4, UTF-16 "日本語" at +16.
        buf[64..68].copy_from_slice(&3u32.to_le_bytes());
        let units: Vec<u16> = "日本語".encode_utf16().collect();
        for (i, u) in units.iter().enumerate() {
            buf[80 + i * 2..82 + i * 2].copy_from_slice(&u.to_le_bytes());
        }
        let mem = Mem(&buf);
        assert_eq!(
            format_mem_value(&mem, number_bits(42.0)),
            ("42".to_owned(), Some(42.0))
        );
        assert_eq!(
            format_mem_value(&mem, number_bits(-0.0)),
            ("0".to_owned(), Some(0.0))
        );
        assert_eq!(
            format_mem_value(&mem, number_bits(3.1415926535)),
            ("3.141593".to_owned(), Some(3.1415926535))
        );
        assert_eq!(
            format_mem_value(&mem, bool_bits(true)),
            ("true".to_owned(), None)
        );
        assert_eq!(
            format_mem_value(&mem, string_bits(64)),
            ("日本語".to_owned(), None)
        );
        assert_eq!(monitor_color("data_variable", None), Color::hex(0xFF8C1A));
        assert_eq!(
            monitor_color("data_listcontents", None),
            Color::hex(0xFF661A)
        );
        assert_eq!(monitor_color("sensing_timer", None), Color::hex(0x5CB1D6));
        assert_eq!(
            monitor_color("data_variable", Some("#123456")),
            Color::hex(0x123456)
        );
    }

    #[test]
    fn monitor_tracker_parses_info_json() {
        let info = serde_json::json!({
            "targets": [{
                "name": "Stage",
                "isStage": true,
                "ptr": 1000,
                "variables": [{ "id": "v1", "name": "score", "addr": 2000 }],
                "lists": [{ "id": "l1", "name": "items", "addr": 2048 }]
            }],
            "monitors": [
                { "id": "v1", "mode": "slider", "opcode": "data_variable", "params": { "VARIABLE": "score" }, "x": 10, "y": 15, "visible": true, "sliderMin": 0, "sliderMax": 50, "isDiscrete": true },
                { "id": "l1", "mode": "list", "opcode": "data_listcontents", "params": { "LIST": "items" }, "x": 20, "y": 50, "width": 120, "height": 180, "visible": true }
            ]
        });
        let tracker = MonitorTracker::from_info(info.to_string().as_bytes());
        assert_eq!(tracker.monitors.len(), 2);
        assert_eq!(tracker.monitors[0].snapshot.mode, MonitorMode::Slider);
        assert_eq!(tracker.monitors[0].snapshot.slider_max, 50.0);
        assert_eq!(tracker.monitors[1].snapshot.mode, MonitorMode::List);
        assert_eq!(tracker.monitors[1].snapshot.width, 120.0);
    }
}
