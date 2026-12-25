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
    let stage = whole.stage();
    for round in 0..120 {
        // Many commands are looked up by square.
        let many = if round < 60 { 6 } else if round < 80 { 90 } else { 2000 };
        let lines: Vec<[f32; 10]> = (0..random(many)).map(|_| {
            let (dx, dy) = (random(200) as f32 - 100.0, random(200) as f32 - 100.0);
            let a = if random(2) == 0 { 1.0 } else { 0.5 };
            [a * random(256) as f32 / 255.0, a, 0.0, a, 1.0 + random(40) as f32, (dx * dx + dy * dy).sqrt(), random(480) as f32 - 240.0, random(360) as f32 - 180.0, dx, dy]
        }).collect();
        // Of many lines alone only the last are painted.
        let stamps: Vec<[f32; 16]> = (0..if round < 80 { random(many / 6 + 3) } else { 0 }).map(|_| {
            let mut s = stamp(random(500) as f32 - 250.0, [random(200) as f32, 0.0, 0.0, 0.0, 0.0, 0.0, random(100) as f32]);
            (s[2], s[3], s[4]) = (random(360) as f32 - 180.0, random(360) as f32, 100.0 + random(300) as f32);
            s
        }).collect();
        let runs = [(false, lines.iter().map(|l| &l[..]).collect::<Vec<_>>()), (true, stamps.iter().map(|s| &s[..]).collect())];
        world.commands(round % 7 == 0, &[(runs[0].0, &runs[0].1), (runs[1].0, &runs[1].1)]);
        for renderer in [&mut parts, &mut whole] {
            renderer.flush_pen(&world.mem, CMD);
        }
        for _ in 0..random(many.min(90) / 3 + 2) {
            // Many lines on a large part may come out one step of 255 apart.
            let (left, top, most) = (random(480), random(360), if round < 80 { 150 } else { 60 });
            parts.paint_pen(super::pen::Rect { left, right: (left + random(most)).min(480), top, bottom: (top + random(most)).min(360) });
        }
        // All of them, one after the other.
        for (first, part) in whole.pen.begin(whole.pen.all()) {
            for i in first..whole.pen.log.runs.len() {
                let run = whole.pen.log.runs[i];
                (run.first..run.first + run.count).for_each(|at| painter::one(&mut whole.pen, &mut whole.costumes, stage, if run.stamps { pen::Command::Stamp(at) } else { pen::Command::Line(at) }, part));
            }
        }
        if round % 3 == 0 {
            for y in 0..12 {
                for x in 0..5 {
                    parts.paint_pen(super::pen::Rect { left: x * 96, right: x * 96 + 96, top: y * 30, bottom: y * 30 + 30 });
                }
            }
            assert!(parts.pen.layer == whole.pen.layer, "round {round}");
        }
    }
}

/// Full logs painted on other threads leave the same layer as those that the scripts wait for, whatever comes between.
#[test]
fn full_logs_are_painted_beside_the_scripts() {
    let mut seed = 5u32;
    let mut random = |range: usize| {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        (seed >> 8) as usize % range
    };
    // Lines alone are painted in another way than with stamps between them.
    for (stamped, thick) in [(false, 30), (true, 30), (false, 1), (true, 4)] {
        let ((mut world, mut beside), (_, mut alone)) = (squares("#00f"), squares("#00f"));
        alone.painter.stay_alone();
        let (mut full, mut wipes) = (0, 0);
        for round in 0..200 {
            let lines: Vec<[f32; 10]> = (0..random(600)).map(|_| {
                let (dx, dy) = if random(3) == 0 { (0.0, 0.0) } else { (random(60) as f32 - 30.0, random(60) as f32 - 30.0) };
                let a = [1.0, 1.0, 0.75, 0.3][random(4)];
                [a * random(256) as f32 / 255.0, a * random(256) as f32 / 255.0, 0.0, a, 1.0 + random(thick) as f32, (dx * dx + dy * dy).sqrt(), random(1000) as f32 * 0.5 - 250.0, random(360) as f32 - 180.0, dx, dy]
            }).collect();
            let stamps: Vec<[f32; 16]> = (0..if stamped { random(12) } else { 0 }).map(|_| {
                let mut s = stamp(random(500) as f32 - 250.0, [random(200) as f32, 0.0, 0.0, 0.0, 0.0, 0.0, random(100) as f32]);
                (s[2], s[4]) = (random(360) as f32 - 180.0, 100.0 + random(300) as f32);
                s
            }).collect();
            let (lines, stamps): (Vec<_>, Vec<_>) = (lines.iter().map(|l| &l[..]).collect(), stamps.iter().map(|s| &s[..]).collect());
            let half = lines.len() / 2;
            let wipe = random(25) == 0;
            wipes += wipe as i32;
            world.commands(wipe, &[(false, &lines[..half]), (true, &stamps), (false, &lines[half..])]);
            for renderer in [&mut beside, &mut alone] {
                renderer.pen.most = 20_000;
                renderer.flush_pen(&world.mem, CMD);
            }
            full += beside.pen.away as i32;
            if random(5) == 0 {
                beside.rest(std::time::Instant::now() + std::time::Duration::from_micros([0, 200, 1_000_000][random(3)]));
            }
            if random(6) == 0 {
                let (left, top) = (random(480), random(360));
                let asked = super::pen::Rect { left, right: (left + random(200)).min(480), top, bottom: (top + random(200)).min(360) };
                beside.paint_pen(asked);
                alone.paint_pen(asked);
                for y in asked.top..asked.bottom {
                    let row = |r: &CpuRenderer| r.pen.layer[(y * 480 + asked.left) * 4..(y * 480 + asked.right.max(asked.left)) * 4].to_vec();
                    assert!(row(&beside) == row(&alone), "round {round}, row {y}");
                }
            }
            if random(12) == 0 {
                beside.paint_pen(beside.pen.all());
                alone.paint_pen(alone.pen.all());
                assert!(beside.pen.layer == alone.pen.layer, "round {round}");
            }
        }
        assert!(wipes > 2 && (full > 20 || std::thread::available_parallelism().unwrap().get() < 2), "{full} {wipes}");
        // It may end while something is being painted.
        world.commands(false, &[(false, &vec![&RED_DOT[..]; 3000])]);
        beside.flush_pen(&world.mem, CMD);
    }
}

/// A costume that another thread has decoded, or is just decoding, is not decoded again.
#[test]
fn pictures_are_decoded_once() {
    let mut renderer = CpuRenderer::default();
    let asked = Arc::new(std::sync::Mutex::new(Vec::new()));
    let note = asked.clone();
    renderer.set_source(Box::new(move |id| {
        note.lock().unwrap().push(id);
        let text = format!("<svg viewBox='0 0 80 80'><rect width='{}' height='80' fill='#0{id}f'/>{}</svg>", 10 * id, "<g/>".repeat(20_000));
        (id != 5).then(|| text.into_bytes())
    }));
    let text = format!("<svg viewBox='0 0 80 80'>{}</svg>", " ".repeat(40_000));
    for id in 0..9 {
        renderer.add_costume(id, &CostumeSpec { bytes: Some(text.as_bytes()), format: "svg", cx: 0.0, cy: 0.0, res: 1.0 });
        assert!(renderer.costumes.get(id).unwrap().heavy);
        renderer.costumes.get_mut(id).unwrap().show(100.0);
    }
    // One after the other, and then all at once.
    for id in (0..5).chain([5, 5]).chain([6]) {
        let picture = renderer.costumes.asked_picture(id, [7, 8].into_iter().filter(|_| id == 6));
        assert_eq!(picture.map(|p| (0..80).filter(|x| p.at(*x, 40) != [0; 4]).count() as u32), (id != 5).then_some(10 * id));
    }
    for id in [7, 8] {
        let picture = renderer.costumes.asked_picture(id, std::iter::empty()).unwrap();
        assert_eq!(picture.at(0, 0), [0, 17 * id as u8, 255, 255]);
    }
    let mut asked = asked.lock().unwrap().clone();
    asked.sort();
    asked.dedup();
    // One that is not there may be looked for twice.
    assert_eq!(asked, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
}

/// The shape of a drawing does not depend on what is on its photos.
#[test]
fn photos_do_not_count_for_shapes() {
    let all = include_bytes!("testdata/jpeg.bin");
    let word = |at: usize| u32::from_le_bytes(all[at..at + 4].try_into().unwrap());
    let (mut at, mut n) = (0, 0);
    while word(at) > 0 {
        let file = &all[at + 4..at + 4 + word(at) as usize];
        at += file.len() + 16;
        n += 1;
        if n % 5 != 0 {
            continue;
        }
        let (w, h) = costume::bitmap_size(file).unwrap();
        for more in ["", "image-rendering='optimizeQuality' transform='rotate(20) scale(.7 1.3)'", "opacity='.4' height='30' preserveAspectRatio='xMidYMid slice'"] {
            let text = format!("<svg xmlns:xlink='http://www.w3.org/1999/xlink' viewBox='0 0 90 90'><circle r='30' fill='red' opacity='.5'/><image x='7.3' y='4' width='40' {more} xlink:href='data:image/jpeg;base64,{}'/></svg>", base64_of(file));
            let fonts = svg::Fonts::default();
            let [with, without] = [false, true].map(|shape| svg::draw(&text, [0.0; 2], [90.0; 2], 2.0, &fonts, shape).unwrap());
            assert!(with.rgba.chunks(4).zip(without.rgba.chunks(4)).all(|(a, b)| a[3] == b[3]), "picture {n}, {w} by {h}, {more}");
            assert!(with.rgba != without.rgba);
        }
    }
    assert!(n > 30);
}

/// A photo as large as they come and the small picture that stands for it cover the same.
#[test]
fn shapes_need_no_large_photos() {
    // The parts of a JPEG up to the size, and an Exif part of which nothing is known.
    let photo = |w: u16, h: u16, more: usize| {
        let mut out = vec![0xFF, 0xD8, 0xFF, 0xE1, ((more + 2) >> 8) as u8, (more + 2) as u8];
        out.extend(std::iter::repeat_n(7, more));
        out.extend([0xFF, 0xC0, 0, 17, 8, (h >> 8) as u8, h as u8, (w >> 8) as u8, w as u8, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0, 0xFF, 0xDA]);
        out
    };
    let mut random = 7u64;
    let mut below = move |end: u64| {
        random = random.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (random >> 33) % end
    };
    let fonts = svg::Fonts::default();
    let mut covered = 0;
    for n in 0..90 {
        let (w, h) = (1 + below(1800) as u16, 1 + below(1400) as u16);
        let (w, h) = if n % 3 == 0 { (w / 50 * 50 + 50, h / 50 * 50 + 50) } else { (w, h) };
        let mut n = |most: u64| below(most * 64) as f64 / 64.0;
        let more = match n(6) as u32 {
            4 => format!("transform='rotate({}) scale({} {})' height='{h}'", n(360), n(1) + 0.02, n(1) + 0.02),
            5 => format!("transform='matrix({} 0 0 {} {} {})' height='{h}' ", n(1) + 0.02, n(1) + 0.02, n(9), n(9)),
            0 => format!("transform='rotate({}) scale({} {})'", n(360), n(1) + 0.02, n(1) + 0.02),
            1 => format!("transform='scale({})' opacity='.4'", n(1) + 0.02),
            2 => format!("height='{}' preserveAspectRatio='xMidYMid slice'", n(90)),
            _ => format!("height='{}' image-rendering='optimizeQuality'", n(90)),
        };
        let width = if more.contains("scale") || more.contains("matrix") { w as f64 } else { n(90) };
        let text = |href: String| format!("<svg xmlns:xlink='http://www.w3.org/1999/xlink' viewBox='0 0 90 90'><circle r='30' fill='red' opacity='.5'/><image x='{}' y='{}' width='{width}' {more} xlink:href='{href}'/><path d='M80 80h9v9z'/></svg>", 7.3, 4.0);
        let mut black = Vec::new();
        let mut encoder = png::Encoder::new(&mut black, w as u32, h as u32);
        encoder.set_color(png::ColorType::Grayscale);
        encoder.write_header().unwrap().write_image_data(&vec![0; w as usize * h as usize]).unwrap();
        let draw = |text: &str| svg::draw(text, [0.0; 2], [90.0; 2], 2.0, &fonts, true).unwrap().rgba;
        let want = draw(&text(format!("data:image/png;base64,{}", base64_of(&black))));
        let got = draw(&text(format!("data:image/jpeg;base64,{}", base64_of(&photo(w, h, if n(2) < 1.0 { 40 } else { 9000 })))));
        let off = want.chunks(4).zip(got.chunks(4)).filter(|(a, b)| a[3] != b[3]).count();
        assert_eq!(off, 0, "{w} by {h}, {width} {more}");
        covered += want.chunks(4).filter(|px| px[3] == 255).count();
    }
    assert!(covered > 100_000, "{covered}");
}

/// The outline of a large drawing with a photo is there when somebody asks, and is the one that asking would have made.
#[test]
fn outlines_are_made_beside_the_scripts() {
    let all = include_bytes!("testdata/jpeg.bin");
    let photo = base64_of(&all[4..4 + u32::from_le_bytes(all[..4].try_into().unwrap()) as usize]);
    let padding = "x".repeat(300_000);
    let body = format!("<!--{padding}--><circle cx='50' cy='50' r='30' fill='red'/><image x='7' y='4' width='40' transform='rotate(20)' href='data:image/jpeg;base64,{photo}'/>");
    let new = |asked: bool| {
        let mut renderer = CpuRenderer::default();
        // What a project asks for is known before its costumes are there.
        if asked {
            renderer.touching_is_asked();
        }
        renderer.reset(480.0, 360.0);
        drawing(&mut renderer, 0, 90, 90, &body);
        assert!(renderer.costumes.get(0).unwrap().photo);
        renderer
    };
    let mut world = World::new();
    world.simple(1, 3.0, 4.0, 0);
    let (mut asks, mut waits) = (new(false), new(true));
    waits.draw_frame(&world.mem, CMD, &[target(1)]);
    asks.draw_frame(&world.mem, CMD, &[target(1)]);
    waits.rest(Instant::now() + std::time::Duration::from_secs(20));
    let made = |renderer: &CpuRenderer| renderer.costumes.files.outlines_made();
    // Where the system does not say how much memory was needed before, nothing is made ahead.
    let measured = matches!(crate::engine::rss_mb(), (Some(_), Some(_)));
    if measured && std::thread::available_parallelism().is_ok_and(|n| n.get() > 1) {
        assert_eq!((made(&waits), made(&asks)), (1, 0));
    }
    let mut found = 0;
    for y in -50..50 {
        for x in -50..50 {
            let [a, b] = [&mut asks, &mut waits].map(|r| r.touching_point(&world.mem, target(1), x as f64, y as f64));
            assert_eq!(a, b, "{x} {y}");
            found += a as i32;
        }
    }
    assert!(found > 2000 && found < 9000, "{found}");
    assert_eq!(made(&waits), 0);
}

fn base64_of(data: &[u8]) -> String {
    let digit = |v: u32| b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[v as usize & 63] as char;
    data.chunks(3).flat_map(|c| {
        let v = (0..3).fold(0, |v, i| v << 8 | c.get(i).copied().unwrap_or(0) as u32);
        (0..4).map(move |i| if i <= c.len() { digit(v >> (18 - 6 * i)) } else { '=' })
    }).collect()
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
        assert!(renderer.pen.log.lines.len() <= 9 << 20);
    }
    renderer.paint_pen(renderer.pen.all());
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

/// The colors that `ahead` finds at places where the sprite is not yet are the ones that questions find there.
#[test]
fn colors_in_advance_are_those_of_questions() {
    let new = || {
        let mut renderer = CpuRenderer::default();
        drawing(&mut renderer, 0, 480, 360, "<rect width='480' height='300' fill='#8040c0'/>");
        drawing(&mut renderer, 1, 3, 3, "<rect width='3' height='2' fill='#f00'/><rect y='2' width='2' height='1' fill='#00f'/>");
        drawing(&mut renderer, 2, 40, 24, "<ellipse cx='20' cy='12' rx='20' ry='12' fill='#0f0'/><rect x='18' width='4' height='24' fill='#f0f' opacity='.5'/>");
        renderer
    };
    let mut world = World::new();
    let mut seed = 1u32;
    let mut random = |n: i32| {
        seed = seed.wrapping_mul(1103515245).wrapping_add(12345);
        (seed >> 16) as i32 % n
    };
    let targets: Vec<u32> = (0..4).map(target).collect();
    let (mut told, mut found) = (0, [0; 2]);
    for i in 0..300 {
        let mut kept = new();
        world.simple(0, 0.0, 0.0, 0);
        for other in 2..4 {
            world.simple(other, (random(60) - 30) as f64, (random(40) - 20) as f64, 2);
        }
        let ghost = [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, [0.0, 50.0][random(2) as usize]];
        world.set(2, (random(60) - 30) as f64, 0.0, [90.0, 33.0][random(2) as usize], 100.0, 2, 0, random(5) > 0, &ghost);
        if random(3) == 0 {
            // From now on its smaller box counts.
            kept.touch_bounds(&world.mem, target(2));
        }
        let (x, y) = ((random(60) - 30) as f64, [random(40) - 20, 170 + random(12)][(random(4) == 0) as usize] as f64);
        let size = [100.0, 101.0, 57.0, 200.0, -100.0][random(5) as usize];
        world.set(1, x, y, [90.0, 90.0, -90.0, 33.0][random(4) as usize], size, 1, random(3), true, &[0.0; 7]);
        let mask = [None, None, Some(0xFF0000), Some(0x0000FF)][random(4) as usize];
        let query = |color| ColorQuery { cmd: 0, target: target(1), color, mask, targets: &targets };
        kept.touching_color(&world.mem, &query(0));
        assert!(kept.settled().is_none(), "nobody has seen this scene before");
        kept.touching_color(&world.mem, &query(0xFFFFFF));
        if kept.settled().is_none() {
            continue;
        }
        let step = [(1.0, 0.0), (0.25, 0.0), (0.0, -1.0), (-1.5, 0.75), (7.0, 3.0)][random(5) as usize];
        let places: Vec<(f64, f64)> = (0..12).map(|k| (x + step.0 * k as f64, y + step.1 * k as f64)).collect();
        let (mut seen, mut ends) = (Vec::new(), Vec::new());
        kept.ahead(&world.mem, &query(0), &places, &mut seen, &mut ends);
        assert!(ends.len() <= places.len());
        let mut from = 0;
        for (k, &end) in ends.iter().enumerate() {
            world.f64(target(1) as usize, places[k].0);
            world.f64(target(1) as usize + 8, places[k].1);
            for color in [0x00FF00, 0x8040C0, 0xFFFFFF, 0xFF0000, 0x80F080, 0xC020E0] {
                let answer = seen[from..end].iter().any(|c| (c ^ color) & 0xF8F8F0 == 0);
                assert_eq!(answer, new().touching_color(&world.mem, &query(color)), "scene {i}, place {k}, {color:x}, {mask:?}");
                found[answer as usize] += 1;
            }
            from = end;
            told += 1;
        }
    }
    assert!(told > 1500 && found[1] > 500, "{told} {found:?}");
}

/// A renderer that knows the scene from the questions before says the same as one that has never seen it.
#[test]
fn colors_do_not_depend_on_earlier_questions() {
    let new = || {
        let mut renderer = CpuRenderer::default();
        drawing(&mut renderer, 0, 480, 360, "<rect width='480' height='300' fill='#8040c0'/>");
        // A comb: its teeth end somewhere in the middle of 64 points.
        let teeth: String = (0..13).map(|i| format!("<rect x='{}' width='{}' height='30' fill='#f00'/>", i * 11, 1 + i % 7)).collect();
        drawing(&mut renderer, 1, 150, 30, &teeth);
        drawing(&mut renderer, 2, 40, 24, "<ellipse cx='20' cy='12' rx='20' ry='12' fill='#0f0'/>");
        drawing(&mut renderer, 3, 3, 2, "<rect width='3' height='2' fill='#0f0'/>");
        renderer
    };
    let (mut world, mut kept) = (World::new(), new());
    world.simple(0, 0.0, 0.0, 0);
    let mut seed = 1u32;
    let mut random = |n: i32| {
        seed = seed.wrapping_mul(1103515245).wrapping_add(12345);
        (seed >> 16) as i32 % n
    };
    let targets: Vec<u32> = (0..4).map(target).collect();
    let mut found = 0;
    for i in 0..3000 {
        // Mostly only the asker moves, a point at a time. It is often at its own size, and seldom turned.
        if i % 40 == 0 {
            for other in 2..4 {
                world.simple(other, (random(400) - 200) as f64, (random(300) - 150) as f64, 2);
            }
        }
        if i % 10 == 0 {
            let size = [100.0, 100.0, 101.0, 57.0, 200.0, -100.0][random(6) as usize];
            world.set(1, (random(480) - 240) as f64 + [0.0, 0.5][random(2) as usize], (random(360) - 180) as f64, [90.0, 90.0, -90.0, 33.0][random(4) as usize], size, 1 + random(3), random(3), true, &[0.0; 7]);
        } else if i % 3 == 0 {
            let x = f64::from_le_bytes(world.mem[target(1) as usize..][..8].try_into().unwrap());
            world.f64(target(1) as usize, x + 1.0);
        }
        let color = [0x00FF00, 0x8040C0, 0xFFFFFF, 0xFF0000][random(4) as usize];
        let query = ColorQuery { cmd: 0, target: target(1), color, mask: None, targets: &targets };
        // The slow way: every point that touches, one after the other.
        let mut fresh = new();
        let seen = kept.touching_color(&world.mem, &query);
        assert_eq!(seen, fresh.touching_color(&world.mem, &query), "question {i}");
        found += seen as i32;
        if i % 100 == 0 {
            let place = kept.prepare(&world.mem, target(1)).unwrap();
            kept.outline(place);
            let state = &kept.states[place];
            let (outline, size) = (state.outline.clone().unwrap(), kept.size_of(place));
            let mut columns = Columns::default();
            if outline.columns(&state.affine, state.nearest, [-240, 240, -180, 180], &mut columns) {
                for y in -180..=180 {
                    let mut row = [0u64; 8];
                    outline.touching_columns(&state.affine, state.nearest, y as f64, -240, &columns, &mut row);
                    for x in 0..=480 {
                        assert_eq!(row[x >> 6] >> (x & 63) & 1 != 0, state.touching(size, x as f64 - 240.0, y as f64), "{x} {y} of question {i}");
                    }
                }
            }
        }
    }
    assert!(found > 500 && found < 2500, "{found}");
}
