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
