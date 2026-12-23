//! Checks `rw_native_engine::jsmath` against a case file written by `tools/native-bench/jsmath-check.mjs`
//! (inputs and a JS engine's own `Math` results, as bits). Every mismatch is counted; NaNs only have to be NaN.
//!
//! usage: jsmath-check CASES [chrome|legacy] [--show N] [--bench]
//!        jsmath-check --diff CASES_A CASES_B      (compare two case files with the same inputs)

use rw_native_engine::jsmath;
use std::io::Read;

struct Section {
    name: String,
    arity: usize,
    /// `arity` inputs then the output, per case.
    data: Vec<u64>,
}

fn load(path: &str) -> Vec<Section> {
    let mut bytes = Vec::new();
    std::fs::File::open(path).unwrap_or_else(|e| panic!("{path}: {e}")).read_to_end(&mut bytes).unwrap();
    assert!(bytes.starts_with(b"JSMC1\0\0\0"), "{path}: not a jsmath-check case file");
    let mut at = 8;
    let mut out = Vec::new();
    while at < bytes.len() {
        let len = bytes[at] as usize;
        let name = String::from_utf8_lossy(&bytes[at + 1..at + 1 + len]).into_owned();
        let arity = bytes[at + 1 + len] as usize;
        let count = u64::from_le_bytes(bytes[at + 2 + len..at + 10 + len].try_into().unwrap()) as usize;
        at += 10 + len;
        let words = count * (arity + 1);
        let data = bytes[at..at + words * 8].chunks_exact(8).map(|c| u64::from_le_bytes(c.try_into().unwrap())).collect();
        at += words * 8;
        out.push(Section { name, arity, data });
    }
    out
}

fn same(a: u64, b: u64) -> bool {
    a == b || (f64::from_bits(a).is_nan() && f64::from_bits(b).is_nan())
}

type F1 = fn(f64) -> f64;
type F2 = fn(f64, f64) -> f64;
enum F {
    One(F1),
    Two(F2),
}

fn lookup(profile: &str, name: &str) -> Option<F> {
    use F::*;
    Some(match (profile, name) {
        (_, "round") => One(jsmath::js_round),
        ("chrome", "sin") => One(jsmath::sin),
        ("chrome", "cos") => One(jsmath::cos),
        ("chrome", "tan") => One(jsmath::tan_raw),
        ("chrome", "asin") => One(jsmath::asin),
        ("chrome", "acos") => One(jsmath::acos),
        ("chrome", "atan") => One(jsmath::atan),
        ("chrome", "atan2") => Two(jsmath::atan2),
        ("chrome", "ln") => One(jsmath::ln),
        ("chrome", "log10") => One(jsmath::log10),
        ("chrome", "exp") => One(jsmath::exp),
        ("chrome", "pow") => Two(jsmath::pow),
        ("chrome", "scratch_tan") => One(jsmath::scratch_tan),
        ("legacy", "sin") => One(jsmath::legacy::sin),
        ("legacy", "cos") => One(jsmath::legacy::cos),
        ("legacy", "tan") => One(jsmath::legacy::tan),
        ("legacy", "asin") => One(jsmath::legacy::asin),
        ("legacy", "acos") => One(jsmath::legacy::acos),
        ("legacy", "atan") => One(jsmath::legacy::atan),
        ("legacy", "atan2") => Two(jsmath::legacy::atan2),
        ("legacy", "ln") => One(jsmath::legacy::ln),
        ("legacy", "log10") => One(jsmath::legacy::log10),
        ("legacy", "exp") => One(jsmath::legacy::exp),
        ("legacy", "pow") => Two(jsmath::legacy::pow),
        ("legacy", "scratch_tan") => One(jsmath::scratch_tan), // follows the profile set in main
        ("libm", "sin") => One(libm::sin),
        ("libm", "cos") => One(libm::cos),
        ("libm", "tan") => One(libm::tan),
        ("libm", "asin") => One(libm::asin),
        ("libm", "acos") => One(libm::acos),
        ("libm", "atan") => One(libm::atan),
        ("libm", "atan2") => Two(libm::atan2),
        ("libm", "ln") => One(libm::log),
        ("libm", "log10") => One(libm::log10),
        ("libm", "exp") => One(libm::exp),
        ("libm", "pow") => Two(libm::pow),
        _ => return None,
    })
}

fn hex(v: u64) -> String {
    format!("{:e} ({v:#018x})", f64::from_bits(v))
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--diff") {
        let (a, b) = (load(&args[1]), load(&args[2]));
        let mut total = 0;
        for (x, y) in a.iter().zip(&b) {
            assert_eq!(x.name, y.name);
            let n = x.arity + 1;
            let bad: Vec<usize> =
                (0..x.data.len() / n).filter(|&i| !same(x.data[i * n + x.arity], y.data[i * n + x.arity])).collect();
            println!("{:12} {:>9} cases {:>9} differ", x.name, x.data.len() / n, bad.len());
            for &i in bad.iter().take(3) {
                let ins: Vec<String> = (0..x.arity).map(|j| hex(x.data[i * n + j])).collect();
                println!("    {:?}: {} / {}", ins, hex(x.data[i * n + x.arity]), hex(y.data[i * n + x.arity]));
            }
            total += bad.len();
        }
        std::process::exit(if total == 0 { 0 } else { 1 });
    }
    let path = args.first().expect("usage: jsmath-check CASES [chrome|legacy|libm] [--show N] [--bench]");
    let profile = args.get(1).filter(|a| !a.starts_with("--")).map(String::as_str).unwrap_or("chrome");
    let show: usize = args.iter().position(|a| a == "--show").map(|i| args[i + 1].parse().unwrap()).unwrap_or(5);
    let bench = args.iter().any(|a| a == "--bench");
    jsmath::set_profile(if profile == "legacy" { jsmath::Profile::Legacy } else { jsmath::Profile::Chrome });
    let mut total = 0;
    for s in load(path) {
        let Some(f) = lookup(profile, &s.name) else {
            println!("{:12} (not in profile {profile})", s.name);
            continue;
        };
        let n = s.arity + 1;
        let cases = s.data.len() / n;
        let mut bad = 0;
        let start = std::time::Instant::now();
        let mut sink = 0u64;
        for i in 0..cases {
            let r = &s.data[i * n..i * n + n];
            let got = match f {
                F::One(f) => f(f64::from_bits(r[0])),
                F::Two(f) => f(f64::from_bits(r[0]), f64::from_bits(r[1])),
            }
            .to_bits();
            sink ^= got;
            if !same(got, r[s.arity]) {
                bad += 1;
                if bad <= show {
                    let ins: Vec<String> = (0..s.arity).map(|j| hex(r[j])).collect();
                    println!("  {} {:?}: want {} got {}", s.name, ins, hex(r[s.arity]), hex(got));
                }
            }
        }
        let el = start.elapsed();
        let timing = if bench {
            format!("  {:6.1} ns/call", el.as_secs_f64() * 1e9 / cases as f64)
        } else {
            String::new()
        };
        std::hint::black_box(sink);
        println!("{:12} {:>9} cases {:>9} mismatches{timing}", s.name, cases, bad);
        total += bad;
    }
    println!("total mismatches: {total}");
    std::process::exit(if total == 0 { 0 } else { 1 });
}
