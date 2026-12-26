//! Implements `rw_native_engine::render::Renderer` on the scripts' thread: answers touching, bounds and color
//! questions on the CPU via `CpuRenderer`, and copies pen commands and sprite state into a reused `Picture`
//! handed to the drawing thread through `picture::Mailbox`.

use crate::picture::{Bubble, Line, Look, Mailbox, Picture, Run, Stamp};
use rw_native_engine::render::{Bounds, ColorQuery, CostumeSpec, Metrics, Renderer, Source};
use rw_native_engine::render_cpu::{CostumeCatalog, CpuRenderer};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::time::Instant;

const LINE_BYTES: usize = std::mem::size_of::<Line>();
const STAMP_BYTES: usize = std::mem::size_of::<Stamp>();
const RUN_BYTES: usize = 12;

/// Stage renderer owned by `NativeProject` on the scripts' thread.
pub struct StageRenderer {
    cpu: CpuRenderer,
    mailbox: Mailbox,
    /// Reused across frames; `Mailbox::send` swaps it with an empty buffer whose capacity stays warm.
    picture: Picture,
    stage: [f32; 2],
    high_quality: bool,
    /// What `high_quality` should be, set from outside while the project owns the renderer.
    wanted_quality: Arc<AtomicBool>,
    asks_colors: bool,
    asks_touching: bool,
    bubbles: HashMap<u32, (String, bool)>,
    costumes_dirty: bool,
    pen_empty: bool,
    sent_first: bool,
    last_looks: Vec<Look>,
    last_bubbles: Vec<Bubble>,
}

impl StageRenderer {
    pub fn new(mailbox: Mailbox) -> Self {
        StageRenderer {
            cpu: CpuRenderer::default(),
            mailbox,
            picture: Picture::default(),
            stage: [480.0, 360.0],
            high_quality: false,
            wanted_quality: Arc::default(),
            asks_colors: true,
            asks_touching: false,
            bubbles: HashMap::new(),
            costumes_dirty: true,
            pen_empty: true,
            sent_first: false,
            last_looks: Vec::new(),
            last_bubbles: Vec::new(),
        }
    }

    /// Turns the "high quality pen" on and off from the next frame on.
    pub fn quality_switch(&self) -> Arc<AtomicBool> {
        self.wanted_quality.clone()
    }

    fn set_high_quality(&mut self, on: bool) {
        if self.high_quality != on {
            self.high_quality = on;
            self.cpu.set_high_quality(on);
            self.sent_first = false;
        }
    }

    pub fn add_font(&mut self, family: &str, data: Vec<u8>) {
        self.cpu.add_font(family, data);
    }

    pub fn catalog(&self) -> CostumeCatalog {
        self.cpu.catalog()
    }

    #[cfg(test)]
    pub(crate) fn cpu(&self) -> &CpuRenderer {
        &self.cpu
    }

    /// Copies waiting pen commands from wasm linear memory into `self.picture.pen` as whole slices.
    /// Does not touch `self.cpu`.
    fn copy_pen(&mut self, mem: &[u8], cmd: u32) {
        if cmd == 0 {
            return;
        }
        let base = cmd as usize;
        let Some(header) = mem.get(base..base + 40) else {
            return;
        };
        let head =
            |i: usize| u32::from_le_bytes(header[i * 4..i * 4 + 4].try_into().unwrap()) as usize;
        let cleared = head(9) != 0;
        let run_count = head(7);
        if !cleared && run_count == 0 {
            return;
        }
        if cleared {
            self.picture.pen.runs.clear();
            self.picture.pen.lines.clear();
            self.picture.pen.stamps.clear();
            self.picture.pen.wiped = true;
        }
        if run_count == 0 {
            return;
        }

        let (lines_ptr, line_count) = (head(0), head(1));
        let (stamps_ptr, stamp_count) = (head(3), head(4));
        let runs_ptr = head(6);

        let slice = |ptr: usize, count: usize, stride: usize| -> Option<&[u8]> {
            if count == 0 {
                return Some(&[]);
            }
            let len = count.checked_mul(stride)?;
            mem.get(ptr..ptr.checked_add(len)?)
        };
        let (Some(lines_bytes), Some(stamps_bytes), Some(runs_bytes)) = (
            slice(lines_ptr, line_count, LINE_BYTES),
            slice(stamps_ptr, stamp_count, STAMP_BYTES),
            slice(runs_ptr, run_count, RUN_BYTES),
        ) else {
            return;
        };

        // Check whether runs consume lines and stamps sequentially from 0 (always true for rt.wasm).
        let (mut next_line, mut next_stamp, mut sequential) = (0usize, 0usize, true);
        for raw in runs_bytes.chunks_exact(RUN_BYTES) {
            let stamps = u32::from_le_bytes(raw[0..4].try_into().unwrap()) != 0;
            let first = u32::from_le_bytes(raw[4..8].try_into().unwrap()) as usize;
            let count = u32::from_le_bytes(raw[8..12].try_into().unwrap()) as usize;
            if count == 0 {
                continue;
            }
            if stamps {
                if first.checked_add(count).is_none_or(|end| end > stamp_count) {
                    return;
                }
                if first != next_stamp {
                    sequential = false;
                }
                next_stamp = first + count;
            } else {
                if first.checked_add(count).is_none_or(|end| end > line_count) {
                    return;
                }
                if first != next_line {
                    sequential = false;
                }
                next_line = first + count;
            }
        }

        if sequential && next_line == line_count && next_stamp == stamp_count {
            append_lines(&mut self.picture.pen.lines, lines_bytes);
            append_stamps(&mut self.picture.pen.stamps, stamps_bytes);
            for raw in runs_bytes.chunks_exact(RUN_BYTES) {
                let stamps = u32::from_le_bytes(raw[0..4].try_into().unwrap()) != 0;
                let count = u32::from_le_bytes(raw[8..12].try_into().unwrap());
                if count != 0 {
                    push_run(&mut self.picture.pen.runs, stamps, count);
                }
            }
        } else {
            for raw in runs_bytes.chunks_exact(RUN_BYTES) {
                let stamps = u32::from_le_bytes(raw[0..4].try_into().unwrap()) != 0;
                let first = u32::from_le_bytes(raw[4..8].try_into().unwrap()) as usize;
                let count = u32::from_le_bytes(raw[8..12].try_into().unwrap()) as usize;
                if count == 0 {
                    continue;
                }
                if stamps {
                    append_stamps(
                        &mut self.picture.pen.stamps,
                        &stamps_bytes[first * STAMP_BYTES..(first + count) * STAMP_BYTES],
                    );
                } else {
                    append_lines(
                        &mut self.picture.pen.lines,
                        &lines_bytes[first * LINE_BYTES..(first + count) * LINE_BYTES],
                    );
                }
                push_run(&mut self.picture.pen.runs, stamps, count as u32);
            }
        }
    }
}

fn push_run(runs: &mut Vec<Run>, stamps: bool, count: u32) {
    if let Some(last) = runs.last_mut().filter(|last| last.stamps == stamps) {
        last.count += count;
    } else {
        runs.push(Run { stamps, count });
    }
}

fn append_lines(dst: &mut Vec<Line>, bytes: &[u8]) {
    if bytes.is_empty() {
        return;
    }
    #[cfg(target_endian = "little")]
    if let Ok(slice) = bytemuck::try_cast_slice::<u8, Line>(bytes) {
        dst.extend_from_slice(slice);
        return;
    }
    dst.reserve(bytes.len() / LINE_BYTES);
    for chunk in bytes.chunks_exact(LINE_BYTES) {
        let mut line = [0.0f32; 10];
        for (slot, b) in line.iter_mut().zip(chunk.chunks_exact(4)) {
            *slot = f32::from_le_bytes(b.try_into().unwrap());
        }
        dst.push(line);
    }
}

fn append_stamps(dst: &mut Vec<Stamp>, bytes: &[u8]) {
    if bytes.is_empty() {
        return;
    }
    #[cfg(target_endian = "little")]
    if let Ok(slice) = bytemuck::try_cast_slice::<u8, Stamp>(bytes) {
        dst.extend_from_slice(slice);
        return;
    }
    dst.reserve(bytes.len() / STAMP_BYTES);
    for chunk in bytes.chunks_exact(STAMP_BYTES) {
        let mut stamp = [0.0f32; 16];
        for (slot, b) in stamp.iter_mut().zip(chunk.chunks_exact(4)) {
            *slot = f32::from_le_bytes(b.try_into().unwrap());
        }
        dst.push(stamp);
    }
}

#[inline(always)]
fn f64_at(t: &[u8], at: usize) -> f64 {
    f64::from_le_bytes(t[at..at + 8].try_into().unwrap())
}

#[inline(always)]
fn i32_at(t: &[u8], at: usize) -> i32 {
    i32::from_le_bytes(t[at..at + 4].try_into().unwrap())
}

impl Renderer for StageRenderer {
    fn reset(&mut self, stage_width: f64, stage_height: f64) {
        self.cpu.reset(stage_width, stage_height);
        self.stage = [stage_width as f32, stage_height as f32];
        self.bubbles.clear();
        self.picture.clear();
        self.picture.stage = self.stage;
        self.costumes_dirty = true;
        self.pen_empty = true;
        self.sent_first = false;
        self.last_looks.clear();
        self.last_bubbles.clear();
    }

    fn read_later(&mut self, source: Source) {
        self.cpu.read_later(source);
    }

    fn add_costume(&mut self, global_id: u32, spec: &CostumeSpec<'_>) -> Metrics {
        self.costumes_dirty = true;
        self.cpu.add_costume(global_id, spec)
    }

    fn touch_bounds(&mut self, mem: &[u8], target: u32) -> Option<Bounds> {
        self.cpu.touch_bounds(mem, target)
    }

    fn touching_point(&mut self, mem: &[u8], target: u32, x: f64, y: f64) -> bool {
        self.cpu.touching_point(mem, target, x, y)
    }

    fn touching_targets(&mut self, mem: &[u8], target: u32, others: &[u32]) -> bool {
        self.cpu.touching_targets(mem, target, others)
    }

    fn touching_color(&mut self, mem: &[u8], query: &ColorQuery<'_>) -> bool {
        if query.cmd != 0 {
            self.copy_pen(mem, query.cmd);
        }
        self.cpu.touching_color(mem, query)
    }

    fn settled(&self) -> Option<u32> {
        self.cpu.settled()
    }

    fn ahead(
        &mut self,
        mem: &[u8],
        query: &ColorQuery<'_>,
        places: &[(f64, f64)],
        seen: &mut Vec<u32>,
        ends: &mut Vec<usize>,
    ) {
        self.cpu.ahead(mem, query, places, seen, ends);
    }

    fn changes(&self) -> u32 {
        self.cpu.changes()
    }

    fn pick(&mut self, mem: &[u8], x: f64, y: f64, targets: &[u32]) -> i32 {
        self.cpu.pick(mem, x, y, targets)
    }

    fn flush_pen(&mut self, mem: &[u8], cmd: u32) {
        self.copy_pen(mem, cmd);
        if self.asks_colors {
            self.cpu.flush_pen(mem, cmd);
        }
    }

    fn draw_frame(&mut self, mem: &[u8], cmd: u32, targets: &[u32]) {
        self.set_high_quality(self.wanted_quality.load(Relaxed));
        self.copy_pen(mem, cmd);
        // CpuRenderer::draw_frame only updates SVG mip scales for touching/color queries and logs pen commands
        // when color questions exist. When a project asks neither, calling it does useless work on every frame.
        if self.asks_colors || self.asks_touching {
            self.cpu.draw_frame(mem, cmd, targets);
        }

        self.picture.looks.clear();
        self.picture.bubbles.clear();
        let has_bubbles = !self.bubbles.is_empty();
        for &target in targets {
            let Some(t) = mem.get(target as usize..target as usize + 192) else {
                continue;
            };
            let visible = i32_at(t, 100) != 0;
            let is_stage = i32_at(t, 124) != 0;
            if !visible && !is_stage {
                continue;
            }
            let style = i32_at(t, 108);
            let raw_dir = f64_at(t, 16);
            let (direction, mirrored) = match style {
                0 => (raw_dir as f32, false),
                1 => (90.0, raw_dir < 0.0),
                _ => (90.0, false),
            };
            let look_idx = self.picture.looks.len() as u32;
            self.picture.looks.push(Look {
                costume: i32_at(t, 188).wrapping_add(i32_at(t, 96)) as u32,
                x: f64_at(t, 0) as f32,
                y: f64_at(t, 8) as f32,
                direction,
                mirrored,
                size: f64_at(t, 24) as f32,
                effects: [
                    f64_at(t, 40) as f32,
                    f64_at(t, 48) as f32,
                    f64_at(t, 56) as f32,
                    f64_at(t, 64) as f32,
                    f64_at(t, 72) as f32,
                    f64_at(t, 80) as f32,
                    f64_at(t, 88) as f32,
                ],
            });
            if has_bubbles && !is_stage {
                if let Some((text, think)) = self.bubbles.get(&target) {
                    self.picture.bubbles.push(Bubble {
                        look: look_idx,
                        text: text.clone(),
                        think: *think,
                    });
                }
            }
        }

        // Clearing an already-empty pen layer leaves the pixels unchanged.
        if self.picture.pen.wiped && self.picture.pen.runs.is_empty() && self.pen_empty {
            self.picture.pen.wiped = false;
        }
        let pen_changed = !self.picture.pen.is_empty();
        let changed = !self.sent_first
            || self.costumes_dirty
            || pen_changed
            || self.picture.looks != self.last_looks
            || self.picture.bubbles != self.last_bubbles;
        if !changed {
            self.picture.clear();
            return;
        }

        if self.picture.pen.wiped {
            self.pen_empty = self.picture.pen.runs.is_empty();
        } else if !self.picture.pen.runs.is_empty() {
            self.pen_empty = false;
        }
        self.last_looks.clear();
        self.last_looks.extend_from_slice(&self.picture.looks);
        if !self.picture.bubbles.is_empty() || !self.last_bubbles.is_empty() {
            self.last_bubbles.clone_from(&self.picture.bubbles);
        }
        self.picture.stage = self.stage;
        self.picture.high_quality = self.high_quality;
        if self.costumes_dirty {
            self.picture.costumes = Some(self.cpu.catalog());
            self.costumes_dirty = false;
        }
        self.sent_first = true;
        self.mailbox.send(&mut self.picture);
    }

    fn rest(&mut self, until: Instant) {
        self.cpu.rest(until);
    }

    fn set_bubble(&mut self, target: u32, text: Option<&str>, think: bool) {
        self.cpu.set_bubble(target, text, think);
        match text {
            Some(text) if !text.is_empty() => {
                self.bubbles.insert(target, (text.to_owned(), think));
            }
            _ => {
                self.bubbles.remove(&target);
            }
        }
    }

    fn colors_are_never_asked(&mut self) {
        self.asks_colors = false;
        self.cpu.colors_are_never_asked();
    }

    fn touching_is_asked(&mut self) {
        self.asks_touching = true;
        self.cpu.touching_is_asked();
    }

    fn stale(&self) -> bool {
        self.cpu.stale()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CMD: u32 = 512;
    const DATA: usize = 4096;

    fn target(i: usize) -> u32 {
        1024 + i as u32 * 256
    }

    struct World {
        mem: Vec<u8>,
    }

    impl World {
        fn new() -> Self {
            World {
                mem: vec![0; 1 << 20],
            }
        }
        fn f64(&mut self, at: usize, v: f64) {
            self.mem[at..at + 8].copy_from_slice(&v.to_le_bytes());
        }
        fn i32(&mut self, at: usize, v: i32) {
            self.mem[at..at + 4].copy_from_slice(&v.to_le_bytes());
        }

        fn set_target(
            &mut self,
            i: usize,
            x: f64,
            y: f64,
            dir: f64,
            size: f64,
            costume: i32,
            style: i32,
            visible: bool,
            is_stage: bool,
        ) {
            let at = target(i) as usize;
            self.f64(at, x);
            self.f64(at + 8, y);
            self.f64(at + 16, dir);
            self.f64(at + 24, size);
            self.i32(at + 96, costume);
            self.i32(at + 100, visible as i32);
            self.i32(at + 108, style);
            self.i32(at + 124, is_stage as i32);
            self.i32(at + 188, 0);
        }

        fn clear_cmd(&mut self) {
            self.mem[CMD as usize..CMD as usize + 40].fill(0);
        }

        fn set_cmd(&mut self, wipe: bool, runs: &[(bool, &[&[f32]])]) {
            let (mut lines, mut stamps, mut table) =
                (Vec::<f32>::new(), Vec::<f32>::new(), Vec::<[u32; 3]>::new());
            for &(is_stamp, items) in runs {
                let (dst, each) = if is_stamp {
                    (&mut stamps, 16)
                } else {
                    (&mut lines, 10)
                };
                table.push([
                    is_stamp as u32,
                    (dst.len() / each) as u32,
                    items.len() as u32,
                ]);
                for item in items {
                    dst.extend_from_slice(item);
                }
            }
            let mut at = DATA;
            let cmd = CMD as usize;
            self.i32(cmd, at as i32);
            self.i32(cmd + 4, (lines.len() / 10) as i32);
            for v in &lines {
                self.mem[at..at + 4].copy_from_slice(&v.to_le_bytes());
                at += 4;
            }
            self.i32(cmd + 12, at as i32);
            self.i32(cmd + 16, (stamps.len() / 16) as i32);
            for v in &stamps {
                self.mem[at..at + 4].copy_from_slice(&v.to_le_bytes());
                at += 4;
            }
            self.i32(cmd + 24, at as i32);
            self.i32(cmd + 28, table.len() as i32);
            for row in table {
                for v in row {
                    self.mem[at..at + 4].copy_from_slice(&v.to_le_bytes());
                    at += 4;
                }
            }
            self.i32(cmd + 36, wipe as i32);
        }
    }

    #[test]
    fn mid_frame_flush_and_draw_frame_deliver_each_command_once_in_order() {
        let mailbox = Mailbox::default();
        let mut stage = StageRenderer::new(mailbox.clone());
        let mut world = World::new();
        world.set_target(0, 0.0, 0.0, 90.0, 100.0, 0, 0, true, true);
        let targets = [target(0)];

        let l1 = [1.0f32, 0.0, 0.0, 1.0, 2.0, 10.0, 0.0, 0.0, 10.0, 0.0];
        let s1 = [
            0.0f32, 5.0, 6.0, 90.0, 100.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        ];
        let l2 = [0.0f32, 1.0, 0.0, 1.0, 3.0, 5.0, 1.0, 2.0, 5.0, 0.0];

        // Mid-frame flush (as before touching_color), then host resets cmd, then more pen commands before draw_frame.
        world.set_cmd(true, &[(false, &[&l1]), (true, &[&s1])]);
        stage.flush_pen(&world.mem, CMD);
        world.clear_cmd();
        world.set_cmd(false, &[(false, &[&l2])]);
        stage.draw_frame(&world.mem, CMD, &targets);
        world.clear_cmd();

        let mut pic = Picture::default();
        assert!(mailbox.try_take(&mut pic));
        assert!(pic.pen.wiped);
        assert_eq!(pic.pen.lines, vec![l1, l2]);
        assert_eq!(pic.pen.stamps, vec![s1]);
        assert_eq!(
            pic.pen.runs,
            vec![
                Run {
                    stamps: false,
                    count: 1
                },
                Run {
                    stamps: true,
                    count: 1
                },
                Run {
                    stamps: false,
                    count: 1
                }
            ]
        );

        // Unchanged second frame sends nothing.
        stage.draw_frame(&world.mem, CMD, &targets);
        assert!(!mailbox.try_take(&mut pic));
    }

    #[test]
    fn colors_never_asked_skips_cpu_pen_logging() {
        let mailbox = Mailbox::default();
        let mut stage = StageRenderer::new(mailbox.clone());
        stage.colors_are_never_asked();
        let mut world = World::new();
        world.set_target(0, 0.0, 0.0, 90.0, 100.0, 0, 0, true, true);
        let l1 = [1.0f32; 10];
        world.set_cmd(true, &[(false, &[&l1])]);
        stage.flush_pen(&world.mem, CMD);
        world.clear_cmd();
        stage.draw_frame(&world.mem, CMD, &[target(0)]);
        assert_eq!(stage.cpu().pen_log_len(), 0);

        let mut pic = Picture::default();
        assert!(mailbox.try_take(&mut pic));
        assert_eq!(pic.pen.lines.len(), 1);
    }

    #[test]
    fn rotation_styles_and_bubbles_follow_targets() {
        let mailbox = Mailbox::default();
        let mut stage = StageRenderer::new(mailbox.clone());
        let mut world = World::new();
        world.set_target(0, 0.0, 0.0, 90.0, 100.0, 0, 0, true, true);
        world.set_target(1, 10.0, 20.0, -45.0, 100.0, 1, 1, true, false); // left-right, mirrored
        world.set_target(2, 30.0, 40.0, 180.0, 50.0, 2, 2, true, false); // don't rotate
        world.set_target(3, 0.0, 0.0, 0.0, 100.0, 3, 0, false, false); // hidden
        stage.set_bubble(target(1), Some("hello"), true);
        stage.draw_frame(
            &world.mem,
            CMD,
            &[target(0), target(1), target(2), target(3)],
        );

        let mut pic = Picture::default();
        assert!(mailbox.try_take(&mut pic));
        assert_eq!(pic.looks.len(), 3);
        assert_eq!(
            (pic.looks[1].direction, pic.looks[1].mirrored),
            (90.0, true)
        );
        assert_eq!(
            (pic.looks[2].direction, pic.looks[2].mirrored),
            (90.0, false)
        );
        assert_eq!(
            pic.bubbles,
            vec![Bubble {
                look: 1,
                text: "hello".into(),
                think: true
            }]
        );
    }
}
