use super::*;
use crate::picture::{Bubble, Line, Look, Mailbox, Picture};
use crate::stage::StageRenderer;
use rw_native_engine::render::{ColorQuery, CostumeSpec, Renderer, Source};
use rw_native_engine::render_cpu::CpuRenderer;
use rw_native_engine::sb3::ProjectFiles;
use rw_native_engine::{Compiler, NativeProject, Options, engine};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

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

    #[allow(clippy::too_many_arguments)]
    fn set(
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
        fx: [f64; 7],
    ) {
        let at = target(i) as usize;
        self.f64(at, x);
        self.f64(at + 8, y);
        self.f64(at + 16, dir);
        self.f64(at + 24, size);
        for (k, v) in fx.into_iter().enumerate() {
            self.f64(at + 40 + k * 8, v);
        }
        self.i32(at + 96, costume);
        self.i32(at + 100, visible as i32);
        self.i32(at + 108, style);
        self.i32(at + 124, is_stage as i32);
        self.i32(at + 188, 0);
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

    fn clear_cmd(&mut self) {
        self.mem[CMD as usize..CMD as usize + 40].fill(0);
    }
}

fn offscreen_or_skip(width: u32, height: u32) -> Option<Painter> {
    match Painter::new(Target::Offscreen { width, height }) {
        Ok(p) => Some(p),
        Err(err) => {
            eprintln!("skipping GPU test: {err}");
            None
        }
    }
}

/// Mean and max absolute per-channel difference (0..=255) between two RGBA8 images.
fn diff_stats(a: &[u8], b: &[u8]) -> (f64, u8) {
    assert_eq!(a.len(), b.len());
    let (mut sum, mut max) = (0u64, 0u8);
    for (&x, &y) in a.iter().zip(b.iter()) {
        let d = x.abs_diff(y);
        sum += d as u64;
        if d > max {
            max = d;
        }
    }
    (sum as f64 / a.len().max(1) as f64, max)
}

fn non_white_pixels(rgba: &[u8]) -> usize {
    rgba.chunks_exact(4)
        .filter(|px| px[0] != 255 || px[1] != 255 || px[2] != 255)
        .count()
}

fn add_svg(r: &mut dyn Renderer, id: u32, w: u32, h: u32, body: &str) {
    let svg =
        format!(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}">{body}</svg>"#);
    r.add_costume(
        id,
        &CostumeSpec {
            bytes: Some(svg.as_bytes()),
            format: "svg",
            cx: w as f64 / 2.0,
            cy: h as f64 / 2.0,
            res: 1.0,
        },
    );
}

#[test]
fn pen_lines_and_interleaved_stamps_match_cpu() {
    let Some(mut painter) = offscreen_or_skip(480, 360) else {
        return;
    };
    let mailbox = Mailbox::default();
    let mut stage = StageRenderer::new(mailbox.clone());
    let mut cpu = CpuRenderer::default();
    for r in [
        &mut stage as &mut dyn Renderer,
        &mut cpu as &mut dyn Renderer,
    ] {
        add_svg(r, 0, 480, 360, "");
        add_svg(
            r,
            1,
            60,
            60,
            r##"<rect x="4" y="4" width="52" height="52" rx="8" fill="#2266dd"/><circle cx="30" cy="30" r="14" fill="#ffdd33"/>"##,
        );
    }

    let mut world = World::new();
    world.set(0, 0.0, 0.0, 90.0, 100.0, 0, 0, true, true, [0.0; 7]);
    world.set(1, 140.0, -70.0, 120.0, 80.0, 1, 0, true, false, [0.0; 7]);
    let targets = [target(0), target(1)];

    // Interleave: thick red diagonal line -> blue/yellow stamp -> green horizontal line over the stamp -> red dot.
    let line1: Line = [1.0, 0.0, 0.0, 1.0, 10.0, 200.0, -100.0, 60.0, 160.0, -120.0];
    let stamp1: Stamp = [
        1.0, 0.0, 0.0, 45.0, 120.0, 0.0, 30.0, 0.0, 0.0, 0.0, 0.0, 10.0, 20.0, 0.0, 0.0, 0.0,
    ];
    let line2: Line = [0.0, 0.7, 0.2, 0.8, 12.0, 120.0, -60.0, 0.0, 120.0, 0.0];
    let dot: Line = [0.2, 0.2, 0.9, 1.0, 1.0, 0.0, 50.5, -40.5, 0.0, 0.0];

    world.set_cmd(
        true,
        &[
            (false, &[&line1]),
            (true, &[&stamp1]),
            (false, &[&line2, &dot]),
        ],
    );
    stage.draw_frame(&world.mem, CMD, &targets);
    let (_, _, cpu_rgba) = cpu.snapshot(&world.mem, CMD, &targets);
    world.clear_cmd();

    let mut pic = Picture::default();
    assert!(mailbox.try_take(&mut pic));
    painter.paint(&pic, &Overlay::default()).unwrap();
    let (_, _, gpu_rgba) = painter.read_pixels().unwrap();

    let (mean, max) = diff_stats(&gpu_rgba, &cpu_rgba);
    eprintln!(
        "pen+stamps vs CPU: mean={mean:.4}/255 max={max}/255 non_white={}",
        non_white_pixels(&gpu_rgba)
    );
    assert!(non_white_pixels(&gpu_rgba) > 4000);
    assert!(mean < 1.0, "pen+stamps mean diff {mean:.4} too large");

    // Window resize must preserve existing pen ink via GPU copy.
    painter.set_high_quality_pen(true);
    painter.resize(960, 720);
    pic.costumes = None; // installed by now
    pic.pen.clear();
    painter.paint(&pic, &Overlay::default()).unwrap();
    let (_, _, resized_rgba) = painter.read_pixels().unwrap();
    assert!(
        non_white_pixels(&resized_rgba) > 16000,
        "pen ink must survive resize"
    );
}

#[test]
fn all_seven_graphic_effects_match_cpu() {
    let Some(mut painter) = offscreen_or_skip(480, 360) else {
        return;
    };
    let mailbox = Mailbox::default();
    let mut stage = StageRenderer::new(mailbox.clone());
    let mut cpu = CpuRenderer::default();
    let body = r##"<rect x="0" y="0" width="80" height="80" fill="#e04030"/><rect x="10" y="10" width="60" height="30" fill="#30b050"/><circle cx="40" cy="55" r="18" fill="#3060e0"/>"##;
    for r in [
        &mut stage as &mut dyn Renderer,
        &mut cpu as &mut dyn Renderer,
    ] {
        add_svg(r, 0, 480, 360, "");
        add_svg(r, 1, 80, 80, body);
    }

    let cases: [(&str, [f64; 7]); 7] = [
        ("color", [75.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]),
        ("fisheye", [0.0, 60.0, 0.0, 0.0, 0.0, 0.0, 0.0]),
        ("whirl", [0.0, 0.0, 90.0, 0.0, 0.0, 0.0, 0.0]),
        ("pixelate", [0.0, 0.0, 0.0, 40.0, 0.0, 0.0, 0.0]),
        ("mosaic", [0.0, 0.0, 0.0, 0.0, 20.0, 0.0, 0.0]),
        ("brightness", [0.0, 0.0, 0.0, 0.0, 0.0, 35.0, 0.0]),
        ("ghost", [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 50.0]),
    ];

    let mut world = World::new();
    let targets = [target(0), target(1)];
    let mut pic = Picture::default();
    for (name, fx) in cases {
        world.set(0, 0.0, 0.0, 90.0, 100.0, 0, 0, true, true, [0.0; 7]);
        world.set(1, 0.0, 0.0, 90.0, 150.0, 1, 0, true, false, fx);
        stage.draw_frame(&world.mem, CMD, &targets);
        let (_, _, cpu_rgba) = cpu.snapshot(&world.mem, CMD, &targets);
        assert!(mailbox.try_take(&mut pic));
        painter.paint(&pic, &Overlay::default()).unwrap();
        let (_, _, gpu_rgba) = painter.read_pixels().unwrap();
        let (mean, max) = diff_stats(&gpu_rgba, &cpu_rgba);
        eprintln!("effect {name:10}: mean={mean:.4}/255 max={max}/255");
        assert!(mean < 1.5, "effect {name} mean diff {mean:.4} too large");
    }
}

#[test]
fn speech_bubbles_and_overlay_render() {
    let Some(mut painter) = offscreen_or_skip(480, 360) else {
        return;
    };
    let mut cpu = CpuRenderer::default();
    add_svg(&mut cpu, 0, 480, 360, "");
    add_svg(
        &mut cpu,
        1,
        60,
        60,
        r##"<rect width="60" height="60" fill="#3366cc"/>"##,
    );
    painter.costumes(cpu.catalog());

    let mut pic = Picture::default();
    pic.looks.push(Look {
        costume: 0,
        x: 0.0,
        y: 0.0,
        direction: 90.0,
        mirrored: false,
        size: 100.0,
        effects: [0.0; 7],
    });
    pic.looks.push(Look {
        costume: 1,
        x: -40.0,
        y: -20.0,
        direction: 90.0,
        mirrored: false,
        size: 100.0,
        effects: [0.0; 7],
    });
    pic.looks.push(Look {
        costume: 1,
        x: 200.0,
        y: -20.0,
        direction: 90.0,
        mirrored: false,
        size: 100.0,
        effects: [0.0; 7],
    });
    pic.bubbles.push(Bubble {
        look: 1,
        text: "Hello Scratch! This is a wrapped speech bubble.".into(),
        think: false,
    });
    pic.bubbles.push(Bubble {
        look: 2,
        text: "Thinking near right edge...".into(),
        think: true,
    });

    let mut overlay = Overlay::default();
    overlay.items.push(OverlayItem::Quad {
        rect: Rect {
            x: 4.0,
            y: 4.0,
            w: 24.0,
            h: 16.0,
        },
        color: [0.2, 0.8, 0.2, 1.0],
    });
    let icon: Arc<[u8]> = Arc::from([255u8, 0, 0, 255].repeat(16));
    overlay.items.push(OverlayItem::Image {
        rect: Rect {
            x: 34.0,
            y: 4.0,
            w: 16.0,
            h: 16.0,
        },
        id: 1,
        version: 1,
        width: 4,
        height: 4,
        rgba: Some(icon),
        tint: [1.0; 4],
    });

    painter.paint(&pic, &overlay).unwrap();
    let (_, _, rgba) = painter.read_pixels().unwrap();
    // Verify overlay green quad at (10, 10) and red icon at (40, 10).
    let at = |x: usize, y: usize| -> [u8; 4] { rgba[(y * 480 + x) * 4..][..4].try_into().unwrap() };
    assert!(
        at(10, 10)[1] > 180 && at(10, 10)[0] < 80,
        "green overlay quad missing: {:?}",
        at(10, 10)
    );
    assert!(
        at(40, 10)[0] > 240 && at(40, 10)[1] < 20,
        "red overlay image missing: {:?}",
        at(40, 10)
    );
    // Verify bubble dark text/border pixels appeared above the sprites (y < 170, outside overlay bar y >= 24).
    let bubble_pixels = (24..170)
        .flat_map(|y| (0..480).map(move |x| (x, y)))
        .filter(|&(x, y)| {
            let p = at(x, y);
            p[0] < 245 || p[1] < 245 || p[2] < 245
        })
        .count();
    eprintln!("speech+think bubble non-white pixels: {bubble_pixels}");
    assert!(
        bubble_pixels > 500,
        "expected rendered speech & think bubbles"
    );
}

#[test]
fn costumes_are_lazy_evicted_and_keep_no_file_copies_with_source() {
    let Some(mut painter) = offscreen_or_skip(480, 360) else {
        return;
    };
    let svgs: Vec<Vec<u8>> = (0..6)
        .map(|i| format!(r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#{:02x}8080"/></svg>"##, i * 40).into_bytes())
        .collect();
    let reads = Arc::new(Mutex::new(Vec::<u32>::new()));
    let reads_src = reads.clone();
    let svgs_src = svgs.clone();
    let source: Source = Box::new(move |id| {
        reads_src.lock().unwrap().push(id);
        svgs_src.get(id as usize).cloned()
    });

    let mut cpu = CpuRenderer::default();
    cpu.read_later(source);
    for (i, bytes) in svgs.iter().enumerate() {
        cpu.add_costume(
            i as u32,
            &CostumeSpec {
                bytes: Some(bytes),
                format: "svg",
                cx: 32.0,
                cy: 32.0,
                res: 1.0,
            },
        );
    }
    let catalog = cpu.catalog();
    assert!(catalog.has_source());
    assert_eq!(
        catalog.kept_bytes(),
        0,
        "no costume file copies should be kept when Source is present"
    );
    assert!(
        reads.lock().unwrap().is_empty(),
        "costumes must not be decoded before first shown"
    );

    painter.costumes(catalog);
    painter.costumes.set_limits(64 * 1024, 2);

    // Show costume 0 only: only costume 0 is decoded.
    let mut pic = Picture::default();
    pic.looks.push(Look {
        costume: 0,
        x: 0.0,
        y: 0.0,
        direction: 90.0,
        mirrored: false,
        size: 100.0,
        effects: [0.0; 7],
    });
    painter.paint(&pic, &Overlay::default()).unwrap();
    assert_eq!(*reads.lock().unwrap(), vec![0]);
    assert_eq!(painter.costumes.texture_count(), 1);

    // Show costumes 1, 2, 3 one per frame: LRU eviction keeps texture count within limit (2).
    for id in 1..=3 {
        pic.looks[0].costume = id;
        painter.paint(&pic, &Overlay::default()).unwrap();
        assert!(
            painter.costumes.texture_count() <= 2,
            "texture count {} exceeded limit",
            painter.costumes.texture_count()
        );
    }
}

/// Wrapper that forwards all `Renderer` calls to `CpuRenderer` while keeping `keeps_pen = true`
/// so `CpuRenderer::snapshot` includes the pen layer even when the project never asks for colors.
struct SnapshotCpu {
    cpu: Arc<Mutex<CpuRenderer>>,
    last_targets: Arc<Mutex<Vec<u32>>>,
}

impl Renderer for SnapshotCpu {
    fn reset(&mut self, w: f64, h: f64) {
        self.cpu.lock().unwrap().reset(w, h);
    }
    fn read_later(&mut self, s: Source) {
        self.cpu.lock().unwrap().read_later(s);
    }
    fn add_costume(
        &mut self,
        id: u32,
        spec: &CostumeSpec<'_>,
    ) -> rw_native_engine::render::Metrics {
        self.cpu.lock().unwrap().add_costume(id, spec)
    }
    fn touch_bounds(&mut self, m: &[u8], t: u32) -> Option<Bounds> {
        self.cpu.lock().unwrap().touch_bounds(m, t)
    }
    fn touching_point(&mut self, m: &[u8], t: u32, x: f64, y: f64) -> bool {
        self.cpu.lock().unwrap().touching_point(m, t, x, y)
    }
    fn touching_targets(&mut self, m: &[u8], t: u32, o: &[u32]) -> bool {
        self.cpu.lock().unwrap().touching_targets(m, t, o)
    }
    fn touching_color(&mut self, m: &[u8], q: &ColorQuery<'_>) -> bool {
        self.cpu.lock().unwrap().touching_color(m, q)
    }
    fn settled(&self) -> Option<u32> {
        self.cpu.lock().unwrap().settled()
    }
    fn ahead(
        &mut self,
        m: &[u8],
        q: &ColorQuery<'_>,
        p: &[(f64, f64)],
        s: &mut Vec<u32>,
        e: &mut Vec<usize>,
    ) {
        self.cpu.lock().unwrap().ahead(m, q, p, s, e);
    }
    fn changes(&self) -> u32 {
        self.cpu.lock().unwrap().changes()
    }
    fn pick(&mut self, m: &[u8], x: f64, y: f64, t: &[u32]) -> i32 {
        self.cpu.lock().unwrap().pick(m, x, y, t)
    }
    fn flush_pen(&mut self, m: &[u8], c: u32) {
        self.cpu.lock().unwrap().flush_pen(m, c);
    }
    fn draw_frame(&mut self, m: &[u8], c: u32, t: &[u32]) {
        *self.last_targets.lock().unwrap() = t.to_vec();
        self.cpu.lock().unwrap().draw_frame(m, c, t);
    }
    fn rest(&mut self, u: Instant) {
        self.cpu.lock().unwrap().rest(u);
    }
    fn set_bubble(&mut self, t: u32, text: Option<&str>, think: bool) {
        self.cpu.lock().unwrap().set_bubble(t, text, think);
    }
    fn colors_are_never_asked(&mut self) { /* keep pen enabled for snapshot */
    }
    fn touching_is_asked(&mut self) {
        self.cpu.lock().unwrap().touching_is_asked();
    }
    fn stale(&self) -> bool {
        self.cpu.lock().unwrap().stale()
    }
}

fn parse_frames(dir: &Path) -> u64 {
    let Ok(text) = std::fs::read_to_string(dir.join("test.json")) else {
        return 5;
    };
    let Some(pos) = text.find("\"frames\"") else {
        return 5;
    };
    let rest = &text[pos + 8..];
    let Some(colon) = rest.find(':') else {
        return 5;
    };
    rest[colon + 1..]
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect::<String>()
        .parse()
        .unwrap_or(5)
}

#[test]
fn engine_test_projects_match_cpu_snapshot() {
    let Some(probe) = offscreen_or_skip(480, 360) else {
        return;
    };
    let adapter = probe.adapter_info().clone();
    drop(probe);

    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let dist = repo_root.join("engine/dist");
    let projects_dir = repo_root.join("engine/tests/projects");
    let eng = engine::engine().unwrap();
    let modules = match engine::modules(&eng, None).or_else(|_| engine::modules(&eng, Some(&dist)))
    {
        Ok(m) => m,
        Err(err) => {
            eprintln!("skipping engine test project comparison (no engine wasm): {err}");
            return;
        }
    };

    let mut dirs: Vec<PathBuf> = std::fs::read_dir(&projects_dir)
        .unwrap()
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.is_dir() && p.join("project.json").is_file())
        .collect();
    dirs.sort();

    // Limit: mean absolute difference <= 2.0 / 255 per channel.
    // Hardware bilinear/antialiased edge rounding on GPU vs software rounding in CpuRenderer
    // differs by ~0.0-0.5 on typical scenes and up to ~1.5 on dense antialiased shapes, while
    // any wrong color, flipped axis, missing sprite, or broken effect exceeds 5-50+.
    const MAX_MEAN_DIFF: f64 = 2.0;

    let run = move || {
        let mut compiler = Compiler::new(&eng, &modules.bwc).unwrap();
        let mut compared = 0usize;
        eprintln!(
            "comparing engine/tests/projects/* on adapter: {} ({:?})",
            adapter.name, adapter.backend
        );
        for dir in dirs {
            let name = dir.file_name().unwrap().to_string_lossy().to_string();
            let frames = parse_frames(&dir);
            let files = Arc::new(ProjectFiles::open(&dir).unwrap());
            let json = files.project_json().to_vec();
            let options = Options {
                seed: Some(1),
                virtual_clock: Some(crate::VIRTUAL_START_MS),
                ..Options::default()
            };

            // 1. CPU reference snapshot.
            let cpu = Arc::new(Mutex::new(CpuRenderer::default()));
            let last_targets = Arc::new(Mutex::new(Vec::new()));
            let wrapper = SnapshotCpu {
                cpu: cpu.clone(),
                last_targets: last_targets.clone(),
            };
            let mut p_cpu = NativeProject::load_with_assets(
                &eng,
                &modules.rt,
                &mut compiler,
                &json,
                &options,
                &files,
                Box::new(wrapper),
            )
            .unwrap();
            p_cpu.store.data_mut().random = rw_native_engine::project::Random::made_up(1);
            p_cpu.green_flag().unwrap();
            for _ in 0..frames {
                p_cpu.store.data().clock.next_frame();
                p_cpu.step().unwrap();
                p_cpu.store.data().clock.end_frame();
            }
            let targets = last_targets.lock().unwrap().clone();
            let (cw, ch, cpu_rgba) =
                cpu.lock()
                    .unwrap()
                    .snapshot(p_cpu.mem().0, p_cpu.store.data().cmd, &targets);
            let drawn_px = non_white_pixels(&cpu_rgba);
            if drawn_px == 0 {
                eprintln!("  {name:24} frames={frames:2} (blank stage, skipped)");
                continue;
            }

            // 2. GPU off-screen shoot (StageRenderer -> Mailbox -> Painter).
            let mailbox = Mailbox::default();
            let stage = StageRenderer::new(mailbox.clone());
            let mut p_gpu = NativeProject::load_with_assets(
                &eng,
                &modules.rt,
                &mut compiler,
                &json,
                &options,
                &files,
                Box::new(stage),
            )
            .unwrap();
            p_gpu.store.data_mut().random = rw_native_engine::project::Random::made_up(1);
            let mut painter = Painter::new(Target::Offscreen {
                width: cw,
                height: ch,
            })
            .unwrap();
            let overlay = Overlay::default();
            let mut pic = Picture::default();
            let mut painted = false;
            p_gpu.green_flag().unwrap();
            for _ in 0..frames {
                p_gpu.store.data().clock.next_frame();
                p_gpu.step().unwrap();
                p_gpu.store.data().clock.end_frame();
                while mailbox.try_take(&mut pic) {
                    painter.paint(&pic, &overlay).unwrap();
                    painted = true;
                }
            }
            if !painted {
                painter.paint(&pic, &overlay).unwrap();
            }
            let (gw, gh, gpu_rgba) = painter.read_pixels().unwrap();
            assert_eq!((gw, gh), (cw, ch), "{name}: size mismatch");

            let (mean, max) = diff_stats(&gpu_rgba, &cpu_rgba);
            eprintln!(
                "  {name:24} frames={frames:2} drawn_px={drawn_px:6} mean_diff={mean:.4}/255 max_diff={max:3}/255"
            );
            assert!(
                mean <= MAX_MEAN_DIFF,
                "{name}: mean channel diff {mean:.4} > {MAX_MEAN_DIFF}"
            );
            compared += 1;
        }
        assert!(
            compared >= 3,
            "expected to compare multiple drawing test projects, got {compared}"
        );
        eprintln!(
            "compared {compared} drawing projects successfully (limit <= {MAX_MEAN_DIFF}/255)"
        );
    };
    std::thread::Builder::new()
        .stack_size(crate::STACK)
        .spawn(run)
        .unwrap()
        .join()
        .unwrap();
}

#[test]
fn pen_20k_lines_cpu_time_both_threads() {
    let Some(mut painter) = offscreen_or_skip(480, 360) else {
        return;
    };
    const N_LINES: usize = 20_000;
    const WARMUP: usize = 5;
    const ROUNDS: usize = 30;

    let mailbox = Mailbox::default();
    let mut stage = StageRenderer::new(mailbox.clone());
    stage.colors_are_never_asked();
    add_svg(&mut stage, 0, 480, 360, "");

    let mut world = World::new();
    world.set(0, 0.0, 0.0, 90.0, 100.0, 0, 0, true, true, [0.0; 7]);
    let targets = [target(0)];

    // Build 20,000 lines directly into wasm memory once.
    let lines_ptr = DATA;
    for i in 0..N_LINES {
        let t = i as f32 / N_LINES as f32;
        let x0 = (t * 440.0) - 220.0;
        let y0 = ((i % 320) as f32) - 160.0;
        let dx = 12.0f32;
        let dy = -8.0f32;
        let line: Line = [
            t,
            1.0 - t,
            0.5,
            1.0,
            2.0,
            (dx * dx + dy * dy).sqrt(),
            x0,
            -y0,
            dx,
            -dy,
        ];
        let at = lines_ptr + i * 40;
        world.mem[at..at + 40].copy_from_slice(bytemuck::bytes_of(&line));
    }
    let runs_ptr = lines_ptr + N_LINES * 40;
    world.i32(runs_ptr, 0);
    world.i32(runs_ptr + 4, 0);
    world.i32(runs_ptr + 8, N_LINES as i32);
    let cmd = CMD as usize;
    world.i32(cmd, lines_ptr as i32);
    world.i32(cmd + 4, N_LINES as i32);
    world.i32(cmd + 12, runs_ptr as i32);
    world.i32(cmd + 16, 0);
    world.i32(cmd + 24, runs_ptr as i32);
    world.i32(cmd + 28, 1);
    world.i32(cmd + 36, 1);

    let overlay = Overlay::default();
    let mut drawn = Picture::default();
    let mut script_ms = Vec::with_capacity(ROUNDS);
    let mut draw_ms = Vec::with_capacity(ROUNDS);

    for r in 0..WARMUP + ROUNDS {
        let t0 = Instant::now();
        stage.draw_frame(&world.mem, CMD, &targets);
        let s_ms = t0.elapsed().as_secs_f64() * 1000.0;

        let t1 = Instant::now();
        assert!(mailbox.try_take(&mut drawn));
        painter.paint(&drawn, &overlay).unwrap();
        let d_ms = t1.elapsed().as_secs_f64() * 1000.0;

        if r >= WARMUP {
            script_ms.push(s_ms);
            draw_ms.push(d_ms);
        }
    }
    // Wait once at the end and verify pixels were drawn.
    let (_, _, rgba) = painter.read_pixels().unwrap();
    assert!(non_white_pixels(&rgba) > 10_000);

    // Measure unchanged frame cost (no pen commands, same targets).
    world.clear_cmd();
    let t_idle = Instant::now();
    for _ in 0..1000 {
        stage.draw_frame(&world.mem, CMD, &targets);
    }
    let idle_us = t_idle.elapsed().as_secs_f64() * 1000.0; // us per frame (1000 frames -> ms = us/frame)
    assert!(
        !mailbox.try_take(&mut drawn),
        "unchanged frames must not send pictures"
    );

    script_ms.sort_by(f64::total_cmp);
    draw_ms.sort_by(f64::total_cmp);
    let med = |v: &[f64]| v[v.len() / 2];
    let avg = |v: &[f64]| v.iter().sum::<f64>() / v.len() as f64;
    eprintln!(
        "PERF 20k pen lines ({}, {:?}): scripts median={:.3} ms (mean={:.3} ms), drawing CPU median={:.3} ms (mean={:.3} ms), unchanged={:.4} ms",
        painter.adapter_info().name,
        painter.adapter_info().backend,
        med(&script_ms),
        avg(&script_ms),
        med(&draw_ms),
        avg(&draw_ms),
        idle_us / 1000.0,
    );
}
