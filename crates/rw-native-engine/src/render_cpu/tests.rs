//! `testdata/cases.json` holds what scratch-render itself answered (see `testdata/make-cases.cjs`).

use super::*;
use serde_json::Value;

/// A runtime's memory with nothing in it but targets, from 1024 on, and one command buffer.
struct World {
    mem: Vec<u8>,
}

const CMD: u32 = 512;
const PARTS: usize = 1 << 16;

fn target(i: usize) -> u32 { 1024 + i as u32 * 256 }

impl World {
    fn new() -> World { World { mem: vec![0; 1 << 20] } }
    fn f64(&mut self, at: usize, v: f64) { self.mem[at..at + 8].copy_from_slice(&v.to_le_bytes()) }
    fn i32(&mut self, at: usize, v: i32) { self.mem[at..at + 4].copy_from_slice(&v.to_le_bytes()) }

    #[allow(clippy::too_many_arguments)]
    fn set(&mut self, i: usize, x: f64, y: f64, direction: f64, size: f64, costume: i32, style: i32, visible: bool, effects: &[f64]) {
        let at = target(i) as usize;
        for (k, v) in [x, y, direction, size].into_iter().enumerate() {
            self.f64(at + k * 8, v);
        }
        for (k, v) in effects.iter().enumerate() {
            self.f64(at + 40 + k * 8, *v);
        }
        // Costumes are numbered within the sprite, whose first one has a number of its own.
        self.i32(at + 96, costume - 1);
        self.i32(at + 188, 1);
        self.i32(at + 100, visible as i32);
        self.i32(at + 108, style);
        self.i32(at + 124, (i == 0) as i32);
    }

    fn simple(&mut self, i: usize, x: f64, y: f64, costume: i32) { self.set(i, x, y, 90.0, 100.0, costume, 0, true, &[0.0; 7]) }

    /// Fills the command buffer. Runs are taken in the order given.
    fn commands(&mut self, wipe: bool, runs: &[(bool, &[&[f32]])]) {
        let (mut lines, mut stamps, mut table) = (Vec::new(), Vec::new(), Vec::new());
        for (stamp, items) in runs {
            let (list, each) = if *stamp { (&mut stamps, pen::STAMP) } else { (&mut lines, pen::LINE) };
            table.push([*stamp as i32, (list.len() / each) as i32, items.len() as i32]);
            items.iter().for_each(|item| list.extend_from_slice(item));
        }
        let mut at = PARTS;
        let cmd = CMD as usize;
        for (head, list, each) in [(0, &lines, pen::LINE), (3, &stamps, pen::STAMP)] {
            self.i32(cmd + head * 4, at as i32);
            self.i32(cmd + head * 4 + 4, (list.len() / each) as i32);
            for v in list.iter() {
                self.mem[at..at + 4].copy_from_slice(&v.to_le_bytes());
                at += 4;
            }
        }
        self.i32(cmd + 24, at as i32);
        self.i32(cmd + 28, table.len() as i32);
        for v in table.into_iter().flatten() {
            self.i32(at, v);
            at += 4;
        }
        self.i32(cmd + 36, wipe as i32);
    }
}

fn unbase64(text: &str) -> Vec<u8> {
    let digit = |c: u8| b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".iter().position(|d| *d == c).unwrap() as u32;
    let text = text.trim_end_matches('=').as_bytes();
    text.chunks(4)
        .flat_map(|c| {
            let v = c.iter().fold(0, |v, c| v << 6 | digit(*c)) << (6 * (4 - c.len()));
            v.to_be_bytes()[1..c.len()].to_vec()
        })
        .collect()
}

/// serde_json reads the last digit loosely.
fn close(a: [f64; 4], b: &[f64]) -> bool { a.iter().zip(b).all(|(a, b)| (a - b).abs() < 1e-9) }

fn rgb(v: &Value) -> u32 { v.as_array().unwrap().iter().fold(0, |c, v| c << 8 | v.as_u64().unwrap() as u32) }

fn pixel_line(x0: i64, x1: i64, y: i64, color: &Value) -> [f32; 10] {
    let c = |i: usize| color[i].as_f64().unwrap() as f32 / 255.0;
    let length = (x1 - x0) as f32;
    [c(0), c(1), c(2), 1.0, 1.0, length, x0 as f32 + 0.5, -(y as f32 + 0.5), length, 0.0]
}

/// Plays the recorded questions; returns how many of them there were by kind.
fn play(cases: &Value) -> HashMap<String, (usize, usize)> {
    let mut asked: HashMap<String, (usize, usize)> = HashMap::new();
    let n = |v: &Value| v.as_f64().unwrap();
    for (w, case) in cases["worlds"].as_array().unwrap().iter().enumerate() {
        let (mut world, mut renderer) = (World::new(), CpuRenderer::default());
        for (i, c) in case["costumes"].as_array().unwrap().iter().enumerate() {
            let (format, data) = (c["format"].as_str().unwrap(), c["data"].as_str().unwrap());
            let bytes = if format == "svg" { data.as_bytes().to_vec() } else { unbase64(data) };
            let m = renderer.add_costume(i as u32, &CostumeSpec { bytes: Some(&bytes), format, cx: n(&c["cx"]), cy: n(&c["cy"]), res: n(&c["res"]) });
            let want: Vec<f64> = case["metrics"][i].as_array().unwrap().iter().map(n).collect();
            assert!(close([m.width, m.height, m.center_x, m.center_y], &want), "{m:?} for costume {i} of world {w}");
        }
        let count = case["targets"].as_u64().unwrap() as usize;
        let all: Vec<u32> = (0..count).map(target).collect();
        for (k, op) in case["ops"].as_array().unwrap().iter().enumerate() {
            let kind = op[0].as_str().unwrap();
            let i = op[1].as_u64().unwrap_or(0) as usize;
            let yes = |answer: bool, v: &Value| assert_eq!(answer, v == 1, "{op} at {k} in world {w}");
            match kind {
                "set" => {
                    let effects: Vec<f64> = op[9].as_array().unwrap().iter().map(n).collect();
                    world.set(i, n(&op[2]), n(&op[3]), n(&op[4]), n(&op[5]), n(&op[6]) as i32, n(&op[7]) as i32, op[8] == 1, &effects);
                }
                "pen" => {
                    world.commands(false, &[(false, &[&pixel_line(op[1].as_i64().unwrap(), op[2].as_i64().unwrap(), op[3].as_i64().unwrap(), &op[4])])]);
                    renderer.flush_pen(&world.mem, CMD);
                    world.commands(false, &[]);
                }
                "frame" => renderer.draw_frame(&world.mem, CMD, &all),
                "bounds" => {
                    let b = renderer.touch_bounds(&world.mem, target(i)).unwrap();
                    let want: Vec<f64> = op[2].as_array().unwrap().iter().map(n).collect();
                    assert!(close([b.left, b.right, b.top, b.bottom], &want), "{b:?} for {op} at {k} in world {w}");
                }
                "point" => yes(renderer.touching_point(&world.mem, target(i), n(&op[2]), n(&op[3])), &op[4]),
                "pick" => assert_eq!(renderer.pick(&world.mem, n(&op[1]), n(&op[2]), &all) as i64, op[3].as_i64().unwrap(), "{op} at {k} in world {w}"),
                "touching" => {
                    let others: Vec<u32> = op[2].as_array().unwrap().iter().map(|v| target(v.as_u64().unwrap() as usize)).collect();
                    yes(renderer.touching_targets(&world.mem, target(i), &others), &op[3]);
                }
                "color" => {
                    let mask = op[3].is_array().then(|| rgb(&op[3]));
                    let query = ColorQuery { cmd: CMD, target: target(i), color: rgb(&op[2]), mask, targets: &all };
                    yes(renderer.touching_color(&world.mem, &query), &op[4]);
                }
                _ => panic!("{op}"),
            }
            let answers = asked.entry(kind.into()).or_default();
            answers.0 += 1;
            answers.1 += (op.as_array().unwrap().last() == Some(&Value::from(1))) as usize;
        }
    }
    asked
}

#[test]
fn answers_like_scratch_render() {
    let text = match std::env::var("RENDER_CASES") {
        Ok(path) => std::fs::read_to_string(path).unwrap(),
        Err(_) => include_str!("testdata/cases.json").into(),
    };
    let asked = play(&serde_json::from_str(&text).unwrap());
    println!("questions and how many were answered with yes: {asked:?}");
}

fn drawing(renderer: &mut CpuRenderer, id: u32, width: u32, height: u32, body: &str) {
    let text = format!("<svg viewBox='0 0 {width} {height}'>{body}</svg>");
    let spec = CostumeSpec { bytes: Some(text.as_bytes()), format: "svg", cx: width as f64 / 2.0, cy: height as f64 / 2.0, res: 1.0 };
    renderer.add_costume(id, &spec);
}

/// A square of 20 in one color, and a backdrop without anything on it.
fn squares(color: &str) -> (World, CpuRenderer) {
    let (mut world, mut renderer) = (World::new(), CpuRenderer::default());
    drawing(&mut renderer, 0, 20, 20, &format!("<rect width='20' height='20' fill='{color}'/>"));
    drawing(&mut renderer, 1, 480, 360, "");
    world.simple(0, 0.0, 0.0, 1);
    world.simple(1, 0.0, 0.0, 0);
    (world, renderer)
}

fn sees(world: &World, renderer: &mut CpuRenderer, color: u32) -> bool {
    renderer.touching_color(&world.mem, &ColorQuery { cmd: 0, target: target(1), color, mask: None, targets: &[target(0), target(1)] })
}

const RED_DOT: [f32; 10] = [1.0, 0.0, 0.0, 1.0, 5.0, 0.0, 0.0, 0.0, 0.0, 0.0];

/// The square, stamped at (x, 0) with these effects.
fn stamp(x: f32, effects: [f32; 7]) -> [f32; 16] {
    let mut s = [0.0; 16];
    s[1] = x;
    s[3..5].copy_from_slice(&[90.0, 100.0]);
    s[6..13].copy_from_slice(&effects);
    s
}

#[test]
fn pen_is_painted_when_somebody_looks() {
    let (mut world, mut renderer) = squares("#00f");
    world.commands(true, &[(false, &[&RED_DOT])]);
    renderer.flush_pen(&world.mem, CMD);
    assert!(renderer.pen.layer.is_empty());
    assert!(sees(&world, &mut renderer, 0xFF0000));
    assert!(sees(&world, &mut renderer, 0xFFFFFF));
    assert!(!sees(&world, &mut renderer, 0x0000FF));

    // The same frame again changes nothing.
    let before = renderer.pen.revision;
    renderer.draw_frame(&world.mem, CMD, &[target(0), target(1)]);
    assert_eq!((renderer.pen.revision, renderer.pen.log.runs.len()), (before, 1));
    assert!(sees(&world, &mut renderer, 0xFF0000));

    // More on top of it, in the order it was drawn.
    let mut green = RED_DOT;
    (green[0], green[1]) = (0.0, 1.0);
    world.commands(false, &[(false, &[&green]), (true, &[&stamp(100.0, [0.0; 7])])]);
    renderer.flush_pen(&world.mem, CMD);
    assert!(sees(&world, &mut renderer, 0x00FF00));
    world.simple(1, 95.0, 0.0, 0);
    assert!(sees(&world, &mut renderer, 0x0000FF));

    // A wipe alone leaves nothing.
    world.commands(true, &[]);
    renderer.flush_pen(&world.mem, CMD);
    assert!(!sees(&world, &mut renderer, 0x0000FF));
    assert!(sees(&world, &mut renderer, 0xFFFFFF));
}

/// Painting only where somebody looks, in any order and between any commands, ends in the same picture.
#[test]
fn pen_is_painted_in_parts() {
    let mut seed = 99u32;
    let mut random = |range: usize| {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        (seed >> 8) as usize % range
    };
    let ((mut world, mut parts), (_, mut whole)) = (squares("#00f"), squares("#00f"));
    for round in 0..120 {
        // Many commands are looked up by square.
        let many = if round < 60 { 6 } else { 90 };
        let lines: Vec<[f32; 10]> = (0..random(many)).map(|_| {
            let (dx, dy) = (random(200) as f32 - 100.0, random(200) as f32 - 100.0);
            let a = if random(2) == 0 { 1.0 } else { 0.5 };
            [a * random(256) as f32 / 255.0, a, 0.0, a, 1.0 + random(40) as f32, (dx * dx + dy * dy).sqrt(), random(480) as f32 - 240.0, random(360) as f32 - 180.0, dx, dy]
        }).collect();
        let stamps: Vec<[f32; 16]> = (0..random(many / 6 + 3)).map(|_| {
            let mut s = stamp(random(500) as f32 - 250.0, [random(200) as f32, 0.0, 0.0, 0.0, 0.0, 0.0, random(100) as f32]);
            (s[2], s[3], s[4]) = (random(360) as f32 - 180.0, random(360) as f32, 100.0 + random(300) as f32);
            s
        }).collect();
        let runs = [(false, lines.iter().map(|l| &l[..]).collect::<Vec<_>>()), (true, stamps.iter().map(|s| &s[..]).collect())];
        world.commands(round % 7 == 0, &[(runs[0].0, &runs[0].1), (runs[1].0, &runs[1].1)]);
        for renderer in [&mut parts, &mut whole] {
            renderer.flush_pen(&world.mem, CMD);
        }
        for _ in 0..random(many / 3 + 2) {
            let (left, top) = (random(480), random(360));
            parts.paint_pen(super::pen::Rect { left, right: (left + random(150)).min(480), top, bottom: (top + random(150)).min(360) });
        }
        whole.paint_pen(whole.pen.all());
        if round % 3 == 0 {
            parts.paint_pen(parts.pen.all());
            assert!(parts.pen.layer == whole.pen.layer, "round {round}");
        }
    }
}

#[test]
fn stamps_show_effects() {
    let (mut world, mut renderer) = squares("#f00");
    // Color 66.7 turns red into green; brightness 100 makes white, ghost 50 lets white through.
    let color = |c: f32, brightness: f32, ghost: f32| [c, 0.0, 0.0, 0.0, 0.0, brightness, ghost];
    world.commands(true, &[(true, &[&stamp(-60.0, color(200.0 / 3.0, 0.0, 0.0)), &stamp(0.0, color(0.0, 100.0, 0.0)), &stamp(60.0, color(0.0, 0.0, 50.0)), &stamp(120.0, color(0.0, 0.0, 100.0))])]);
    let (width, height, picture) = renderer.snapshot(&world.mem, CMD, &[]);
    assert_eq!((width, height), (480, 360));
    let at = |x: i32| picture[((180 * 480 + 240 + x) * 4) as usize..][..4].to_vec();
    assert_eq!(at(-60), [0, 255, 0, 255]);
    assert_eq!(at(0), [255, 255, 255, 255]);
    let half = at(60);
    assert!(half[0] == 255 && half[1].abs_diff(128) <= 1 && half[2] == half[1], "{half:?}");
    assert_eq!(at(120), [255; 4]);
    // Its edges are where the square's are.
    assert_eq!((at(-71), at(-70), at(-51), at(-50)), (vec![255; 4], vec![0, 255, 0, 255], vec![0, 255, 0, 255], vec![255; 4]));
}

#[test]
fn pen_commands_do_not_pile_up() {
    let (mut world, mut renderer) = squares("#00f");
    let lines: Vec<&[f32]> = vec![&RED_DOT; 20_000];
    world.commands(false, &[(false, &lines)]);
    for _ in 0..60 {
        renderer.flush_pen(&world.mem, CMD);
        assert!(renderer.pen.log.lines.len() <= 5 << 20);
    }
    assert!(!renderer.pen.layer.is_empty());
    assert!(sees(&world, &mut renderer, 0xFF0000));
    renderer.never_reads_pen();
    world.commands(true, &[]);
    renderer.flush_pen(&world.mem, CMD);
    assert!(sees(&world, &mut renderer, 0xFF0000));
}

#[test]
fn costumes_wait_until_they_are_asked_about() {
    let (mut world, mut renderer) = squares("#f00");
    let asked = Arc::new(std::sync::Mutex::new(Vec::new()));
    let note = asked.clone();
    renderer.set_source(Box::new(move |id| {
        note.lock().unwrap().push(id);
        Some(b"<svg viewBox='0 0 8 8'><rect width='4' height='8'/></svg>".to_vec())
    }));
    drawing(&mut renderer, 2, 8, 8, "");
    world.simple(2, 100.0, 0.0, 2);
    // Boxes that do not meet need no pixels.
    assert!(!renderer.touching_targets(&world.mem, target(2), &[target(1)]));
    assert!(asked.lock().unwrap().is_empty());
    world.simple(2, 3.0, 0.0, 2);
    assert!(renderer.touching_targets(&world.mem, target(2), &[target(1)]));
    assert_eq!(*asked.lock().unwrap(), [2]);
    // The right half is empty.
    assert!(!renderer.touching_point(&world.mem, target(2), 6.0, 0.0));
    assert!(renderer.touching_point(&world.mem, target(2), 0.0, 0.0));
    assert_eq!(*asked.lock().unwrap(), [2]);
}

#[test]
fn missing_and_empty_costumes() {
    let mut renderer = CpuRenderer::default();
    let mut add = |bytes: Option<&[u8]>, format: &str| renderer.add_costume(0, &CostumeSpec { bytes, format, cx: 3.0, cy: 4.0, res: 1.0 });
    let stand_in = Metrics { width: 40.0, height: 40.0, center_x: 20.0, center_y: 20.0 };
    assert_eq!(add(None, "png"), stand_in);
    assert_eq!(add(Some(b"<svg"), "svg"), stand_in);
    assert_eq!(add(Some(b"nonsense"), "png"), stand_in);
    assert_eq!(add(Some(b"<svg viewBox='0 0 0 0'/>"), "svg"), Metrics::default());
    let mut world = World::new();
    world.simple(1, 0.0, 0.0, 0);
    assert!(!renderer.touching_point(&world.mem, target(1), 0.0, 0.0));
    assert!(renderer.touch_bounds(&world.mem, target(1)).is_some());
    world.simple(1, 0.0, 0.0, 7);
    assert_eq!(renderer.touch_bounds(&world.mem, target(1)), None);
}

#[test]
fn bitmaps_of_every_kind() {
    use super::costume::decode_bitmap;
    // Two by two in each: red, green, blue, and white or nothing.
    let (red, green, blue, white) = ([255, 0, 0, 255], [0, 255, 0, 255], [0, 0, 255, 255], [255; 4]);
    let gif = unbase64("R0lGODlhAgACAIEAAP8AAAD/AAAA/wAAACH5BAEAAAMALAAAAAACAAIAAAIDRDQFADs=");
    let p = decode_bitmap(&gif).unwrap();
    assert_eq!((p.size(), p.at(0, 0), p.at(1, 0), p.at(0, 1)), ((2, 2), red, green, blue));
    // 24 bits, rows from the bottom, each filled up to 8 bytes.
    let mut bmp = b"BM".to_vec();
    for v in [70, 0, 54, 40, 2, 2, 1 | 24 << 16, 0, 16, 0, 0, 0, 0] {
        bmp.extend((v as u32).to_le_bytes());
    }
    bmp.extend([255, 0, 0, 255, 255, 255, 0, 0, 0, 0, 255, 0, 255, 0, 0, 0]);
    let p = decode_bitmap(&bmp).unwrap();
    assert_eq!((p.size(), p.at(0, 0), p.at(1, 0), p.at(0, 1), p.at(1, 1)), ((2, 2), red, green, blue, white));
}

/// How long typical questions take: `cargo test --release render_cpu -- --ignored --nocapture speed`.
#[test]
#[ignore]
fn speed() {
    let time = |name: &str, n: usize, f: &mut dyn FnMut(usize)| {
        f(0);
        let mut runs: Vec<f64> = (0..5)
            .map(|_| {
                let t = std::time::Instant::now();
                (0..n).for_each(&mut *f);
                t.elapsed().as_secs_f64() * 1e6 / n as f64
            })
            .collect();
        runs.sort_by(f64::total_cmp);
        println!("{name}: {:.3} us", runs[2]);
    };
    let (mut world, mut renderer) = (World::new(), CpuRenderer::default());
    drawing(&mut renderer, 0, 480, 360, "<rect width='480' height='360' fill='#8cf'/>");
    drawing(&mut renderer, 1, 40, 50, "<ellipse cx='20' cy='25' rx='20' ry='25' fill='#f00'/>");
    drawing(&mut renderer, 2, 30, 6, "<path d='M0 3 L30 0 L30 6 Z' fill='#000'/>");
    drawing(&mut renderer, 3, 32, 32, "<rect width='32' height='32' fill='#642'/>");
    drawing(&mut renderer, 4, 30, 60, "<rect width='30' height='60' rx='6' fill='#00f'/>");
    world.simple(0, 0.0, 0.0, 0);
    for i in 0..300 {
        world.simple(2 + i, (i as f64 * 37.0) % 480.0 - 240.0, (i as f64 * 53.0) % 200.0 - 20.0, 1);
        world.simple(400 + i, (i % 16) as f64 * 32.0 - 240.0, -180.0 + (i / 16) as f64 * 32.0 - 400.0 * (i > 63) as i32 as f64, 3);
    }
    let balloons: Vec<u32> = (2..302).map(target).collect();
    time("a dart that misses 300 balloons", 2000, &mut |k| {
        world.set(1, (k % 400) as f64 - 200.0, -150.0, k as f64, 100.0, 2, 0, true, &[0.0; 7]);
        assert!(!renderer.touching_targets(&world.mem, target(1), &balloons));
    });
    time("a dart among 300 balloons", 2000, &mut |k| {
        world.set(1, (k % 400) as f64 - 200.0, (k % 180) as f64 - 60.0, k as f64, 100.0, 2, 0, true, &[0.0; 7]);
        renderer.touching_targets(&world.mem, target(1), &balloons);
    });
    time("300 balloons that move, asked about once", 500, &mut |k| {
        for i in 0..300 {
            world.f64(target(2 + i) as usize, ((i * 37 + k) % 480) as f64 - 240.0);
        }
        renderer.touching_targets(&world.mem, target(1), &balloons);
    });
    let mut scene = vec![target(0)];
    scene.extend((400..700).map(target));
    scene.push(target(1));
    time("a player who moves and does not touch a color, 300 blocks", 1000, &mut |k| {
        world.simple(1, (k % 300) as f64 - 150.0, -40.0, 4);
        let query = ColorQuery { cmd: 0, target: target(1), color: 0x00FF00, mask: None, targets: &scene };
        assert!(!renderer.touching_color(&world.mem, &query));
    });
    time("another color at the same place", 1000, &mut |k| {
        let query = ColorQuery { cmd: 0, target: target(1), color: 0x123400 + k as u32 % 7, mask: None, targets: &scene };
        assert!(!renderer.touching_color(&world.mem, &query));
    });
    time("the same after a block has moved", 1000, &mut |k| {
        world.f64(target(400) as usize, (k % 100) as f64);
        let query = ColorQuery { cmd: 0, target: target(1), color: 0x00FF00, mask: None, targets: &scene };
        assert!(!renderer.touching_color(&world.mem, &query));
    });
    time("touching edge while turning", 2000, &mut |k| {
        world.set(1, 0.0, 0.0, k as f64, 100.0, 1, 0, true, &[0.0; 7]);
        renderer.touch_bounds(&world.mem, target(1)).unwrap();
    });
    let lines: Vec<[f32; 10]> = (0..5000).map(|i| [0.5, 0.2, 1.0, 1.0, 3.0, 25.0, (i * 7 % 480) as f32 - 240.0, (i * 11 % 360) as f32 - 180.0, 15.0, 20.0]).collect();
    let mut lines: Vec<&[f32]> = lines.iter().map(|l| &l[..]).collect();
    time("5000 pen lines, wiped each frame, nobody looks", 50, &mut |_| {
        lines.rotate_left(1);
        world.commands(true, &[(false, &lines)]);
        renderer.flush_pen(&world.mem, CMD);
    });
    time("5000 pen lines, wiped each frame, one color question", 50, &mut |_| {
        lines.rotate_left(1);
        world.commands(true, &[(false, &lines)]);
        let query = ColorQuery { cmd: CMD, target: target(1), color: 0x00FF00, mask: None, targets: &scene };
        renderer.touching_color(&world.mem, &query);
    });
}

/// What is painted lies where questions find it, whichever way a sprite is turned.
#[test]
fn pictures_agree_with_touching() {
    let (mut world, mut renderer) = (World::new(), CpuRenderer::default());
    drawing(&mut renderer, 0, 60, 40, "<path d='M0 0 H60 V10 H20 V40 H0 Z' fill='#102030'/>");
    for (direction, size, style, effects) in [
        (90.0, 100.0, 0, [0.0; 7]),
        (30.0, 250.0, 0, [0.0; 7]),
        (-120.0, 180.0, 1, [0.0; 7]),
        (0.0, 60.0, 0, [0.0; 7]),
        (90.0, 300.0, 0, [0.0, 40.0, 0.0, 0.0, 0.0, 0.0, 0.0]),
        (200.0, 300.0, 0, [0.0, 0.0, 90.0, 0.0, 0.0, 0.0, 0.0]),
        (90.0, 300.0, 0, [0.0, 0.0, 0.0, 0.0, 10.0, 0.0, 0.0]),
    ] {
        world.set(1, 31.0, -17.0, direction, size, 0, style, true, &effects);
        let (w, _, picture) = renderer.snapshot(&world.mem, CMD, &[target(1)]);
        let (mut painted, mut other) = (0, 0);
        for y in -179..180 {
            for x in -240..240 {
                let at = ((180 - y) * w as i32 + x + 240) as usize * 4;
                let paint = picture[at] < 128;
                painted += paint as i32;
                other += (paint != renderer.touching_point(&world.mem, target(1), x as f64, y as f64)) as i32;
            }
        }
        // Edges differ: pixels have their middle between the points that questions look at.
        assert!(painted > 300 && other * 6 < painted, "{direction} {size} {effects:?}: {other} of {painted}");
    }
}
