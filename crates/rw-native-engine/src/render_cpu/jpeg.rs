//! JPEG pictures to the very bytes that browsers show. The standard leaves a decoder some freedom, and projects that
//! read their pictures color by color notice a difference of one, so this does what libjpeg-turbo does: its integer
//! IDCT ("islow"), its triangle filter for the colors that are stored smaller, and its rounding on the way to RGB.
//!
//! Written from the JPEG standard (ITU T.81) and the arithmetic in libjpeg-turbo's jidctint.c, jdsample.c and jdcolor.c
//! (IJG and BSD-3-Clause licenses, Copyright (C) 1991-1998, Thomas G. Lane, and others). What is rare (four colors,
//! arithmetic coding, 12 bits) is left to `None`.

const ZIGZAG: [u8; 64] = [
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

/// Codes of up to 9 bits are looked up at once: value and length, or 0.
const QUICK: u32 = 9;

struct Huffman {
    quick: [u16; 1 << QUICK],
    /// The largest code of each length, and what to add to a code for its place in `values`.
    most: [i32; 18],
    place: [i32; 17],
    values: Vec<u8>,
}

impl Huffman {
    fn new(counts: &[u8], values: &[u8]) -> Huffman {
        let mut h = Huffman { quick: [0; 1 << QUICK], most: [-1; 18], place: [0; 17], values: values.to_vec() };
        let (mut code, mut k) = (0i32, 0usize);
        for (length, &count) in (1u32..).zip(counts) {
            h.place[length as usize] = k as i32 - code;
            for _ in 0..count {
                if length <= QUICK && let Some(&value) = values.get(k) {
                    let first = (code as usize) << (QUICK - length);
                    for entry in h.quick.iter_mut().skip(first).take(1 << (QUICK - length)) {
                        *entry = (value as u16) << 8 | length as u16;
                    }
                }
                code += 1;
                k += 1;
            }
            if count > 0 {
                h.most[length as usize] = code - 1;
            }
            code <<= 1;
        }
        h.most[17] = i32::MAX;
        h
    }
}

/// The coded data between two markers. Past its end there are zeros, as in libjpeg.
struct Bits<'a> {
    data: &'a [u8],
    at: usize,
    held: u64,
    count: u32,
}

impl Bits<'_> {
    fn fill(&mut self) {
        while self.count <= 48 {
            let byte = match self.data.get(self.at) {
                Some(0xFF) => match self.data.get(self.at + 1) {
                    Some(0) => { self.at += 2; 0xFF }
                    _ => 0, // a marker: it stays where it is
                },
                Some(&byte) => { self.at += 1; byte }
                None => 0,
            };
            self.held = self.held << 8 | byte as u64;
            self.count += 8;
        }
    }

    fn peek(&mut self, n: u32) -> u32 {
        if self.count < n {
            self.fill();
        }
        (self.held >> (self.count - n)) as u32 & ((1 << n) - 1)
    }

    fn take(&mut self, n: u32) -> i32 {
        if n == 0 {
            return 0;
        }
        let v = self.peek(n);
        self.count -= n;
        v as i32
    }

    fn value(&mut self, h: &Huffman) -> u8 {
        let quick = h.quick[self.peek(QUICK) as usize];
        if quick != 0 {
            self.count -= quick as u32 & 255;
            return (quick >> 8) as u8;
        }
        let ahead = self.peek(16) as i32;
        for length in QUICK as usize + 1..=16 {
            let code = ahead >> (16 - length);
            if code <= h.most[length] {
                self.count -= length as u32;
                return h.values.get((code + h.place[length]) as usize).copied().unwrap_or(0);
            }
        }
        self.count -= 16;
        0
    }

    /// A number of `n` bits whose first bit tells the sign.
    fn signed(&mut self, n: u32) -> i32 {
        let v = self.take(n);
        if n > 0 && v < 1 << (n - 1) { v - (1 << n) + 1 } else { v }
    }

    /// Behind the next restart marker, if there is one before any other.
    fn restart(&mut self) {
        (self.held, self.count) = (0, 0);
        let mut at = self.at;
        while at + 1 < self.data.len() {
            if self.data[at] == 0xFF && self.data[at + 1] != 0 && self.data[at + 1] != 0xFF {
                if matches!(self.data[at + 1], 0xD0..=0xD7) {
                    self.at = at + 2;
                }
                return;
            }
            at += 1;
        }
    }
}

struct Component {
    id: u8,
    h: usize,
    v: usize,
    table: usize,
    /// Size in blocks: what a scan of this component alone has, and all that is kept.
    blocks: (usize, usize),
    stride: usize,
    /// Size in samples.
    size: (usize, usize),
    data: Vec<[i16; 64]>,
    /// The quantization as it was at the component's first scan.
    quant: Option<[u16; 64]>,
}

/// One scan's coding.
struct Scan {
    from: usize,
    to: usize,
    high: u32,
    low: u32,
}

/// Blocks to come without anything new, in progressive files.
fn block(bits: &mut Bits<'_>, b: &mut [i16; 64], scan: &Scan, progressive: bool, dc: Option<&Huffman>, ac: Option<&Huffman>, last: &mut i32, skip: &mut u32) -> Option<()> {
    if scan.from == 0 {
        if scan.high == 0 {
            let size = bits.value(dc?) as u32;
            if size > 15 {
                return None;
            }
            *last = last.wrapping_add(bits.signed(size));
            b[0] = (*last << scan.low) as i16;
        } else if bits.take(1) != 0 {
            b[0] |= 1 << scan.low;
        }
    }
    if scan.to == 0 {
        return Some(());
    }
    let ac = ac?;
    if !progressive {
        let mut k = 1;
        while k < 64 {
            let v = bits.value(ac);
            let (run, size) = ((v >> 4) as usize, v as u32 & 15);
            if size == 0 {
                if run != 15 {
                    break;
                }
                k += 16;
                continue;
            }
            k += run;
            let value = bits.signed(size);
            if k < 64 {
                b[ZIGZAG[k] as usize] = value as i16;
            }
            k += 1;
        }
        return Some(());
    }
    if scan.high == 0 {
        if *skip > 0 {
            *skip -= 1;
            return Some(());
        }
        let mut k = scan.from.max(1);
        while k <= scan.to {
            let v = bits.value(ac);
            let (run, size) = ((v >> 4) as usize, v as u32 & 15);
            if size == 0 {
                if run != 15 {
                    *skip = (1 << run) - 1 + bits.take(run as u32) as u32;
                    break;
                }
                k += 16;
                continue;
            }
            k += run;
            let value = bits.signed(size) << scan.low;
            if k < 64 {
                b[ZIGZAG[k] as usize] = value as i16;
            }
            k += 1;
        }
        return Some(());
    }
    // One more bit for what is known already, and new ones between.
    let (plus, minus) = (1i16 << scan.low, -1i16 << scan.low);
    let refine = |bits: &mut Bits<'_>, c: &mut i16| {
        if bits.take(1) != 0 && *c & plus == 0 {
            *c += if *c >= 0 { plus } else { minus };
        }
    };
    let mut k = scan.from.max(1);
    if *skip == 0 {
        while k <= scan.to {
            let v = bits.value(ac);
            let (mut run, size) = ((v >> 4) as i32, v & 15);
            let mut new = 0;
            if size == 0 {
                if run != 15 {
                    *skip = (1 << run) + bits.take(run as u32) as u32;
                    break;
                }
            } else {
                new = if bits.take(1) != 0 { plus } else { minus };
            }
            while k <= scan.to {
                let c = &mut b[ZIGZAG[k] as usize];
                if *c != 0 {
                    refine(bits, c);
                } else {
                    run -= 1;
                    if run < 0 {
                        break;
                    }
                }
                k += 1;
            }
            if new != 0 && k <= scan.to {
                b[ZIGZAG[k] as usize] = new;
            }
            k += 1;
        }
    }
    if *skip > 0 {
        while k <= scan.to {
            let c = &mut b[ZIGZAG[k] as usize];
            if *c != 0 {
                refine(bits, c);
            }
            k += 1;
        }
        *skip -= 1;
    }
    Some(())
}

/// Eight numbers at once: the compiler makes one instruction of each of these.
type Eight = [i32; 8];

#[inline(always)]
fn add(a: Eight, b: Eight) -> Eight { std::array::from_fn(|i| a[i].wrapping_add(b[i])) }
#[inline(always)]
fn sub(a: Eight, b: Eight) -> Eight { std::array::from_fn(|i| a[i].wrapping_sub(b[i])) }
#[inline(always)]
fn times(a: Eight, by: i32) -> Eight { a.map(|v| v.wrapping_mul(by)) }

/// jidctint.c: one pass of `jpeg_idct_islow` over eight columns.
#[inline(always)]
fn pass(v: [Eight; 8], shift: u32) -> [Eight; 8] {
    const F0_298: i32 = 2446;
    const F0_390: i32 = 3196;
    const F0_541: i32 = 4433;
    const F0_765: i32 = 6270;
    const F0_899: i32 = 7373;
    const F1_175: i32 = 9633;
    const F1_501: i32 = 12299;
    const F1_847: i32 = 15137;
    const F1_961: i32 = 16069;
    const F2_053: i32 = 16819;
    const F2_562: i32 = 20995;
    const F3_072: i32 = 25172;
    let z1 = times(add(v[2], v[6]), F0_541);
    let (t2, t3) = (sub(z1, times(v[6], F1_847)), add(z1, times(v[2], F0_765)));
    let (t0, t1) = (times(add(v[0], v[4]), 1 << 13), times(sub(v[0], v[4]), 1 << 13));
    let even = [add(t0, t3), add(t1, t2), sub(t1, t2), sub(t0, t3)];
    let (z1, z2, z3, z4) = (add(v[7], v[1]), add(v[5], v[3]), add(v[7], v[3]), add(v[5], v[1]));
    let z5 = times(add(z3, z4), F1_175);
    let (z1, z2) = (times(z1, -F0_899), times(z2, -F2_562));
    let (z3, z4) = (add(times(z3, -F1_961), z5), add(times(z4, -F0_390), z5));
    let odd = [
        add(add(times(v[1], F1_501), z1), z4),
        add(add(times(v[3], F3_072), z2), z3),
        add(add(times(v[5], F2_053), z2), z4),
        add(add(times(v[7], F0_298), z1), z3),
    ];
    let round = |v: Eight| v.map(|v| v.wrapping_add(1 << (shift - 1)) >> shift);
    let [a, b, c, d] = std::array::from_fn(|i| round(add(even[i], odd[i])));
    let [h, g, f, e] = std::array::from_fn(|i| round(sub(even[i], odd[i])));
    [a, b, c, d, e, f, g, h]
}

#[inline(always)]
fn turned(v: [Eight; 8]) -> [Eight; 8] { std::array::from_fn(|y| std::array::from_fn(|x| v[x][y])) }

/// jidctint.c: `jpeg_idct_islow`.
#[inline(always)]
fn idct(b: &[i16; 64], quant: &[u16; 64], out: &mut [u8], stride: usize) {
    // Large parts of most pictures have one color in each block.
    if b[1..].iter().fold(0, |any, v| any | v) == 0 {
        // Both passes: the first by 4 to the left, the second by 5 to the right, rounded.
        let v = (b[0] as i32 * quant[0] as i32 * 4 + 16) >> 5;
        out.chunks_mut(stride).take(8).for_each(|row| row[..8].fill((v + 128).clamp(0, 255) as u8));
        return;
    }
    let columns: [Eight; 8] = std::array::from_fn(|y| std::array::from_fn(|x| b[y * 8 + x] as i32 * quant[y * 8 + x] as i32));
    let rows = turned(pass(turned(pass(columns, 11)), 18));
    for (row, to) in rows.iter().zip(out.chunks_mut(stride)) {
        let row = row.map(|v| (v + 128).clamp(0, 255) as u8);
        to[..8].copy_from_slice(&row);
    }
}

/// jdsample.c: the row `y` of a component at the size of the picture. `width` and `height` are those of `from`, whose rows
/// are `stride` apart; the result is `across` times as wide and `down` times as high.
#[inline(always)]
fn enlarge(from: &[u8], stride: usize, (width, height): (usize, usize), across: usize, down: usize, y: usize, sums: &mut Vec<u16>, to: &mut [u8]) {
    let row = |y: usize| &from[y * stride..][..width];
    let near = row(y / down);
    // The other row that counts: above for the upper half, below for the lower one.
    let far = if y % 2 == 0 { row((y / 2).saturating_sub(1)) } else { row((y / 2 + 1).min(height - 1)) };
    match (across, down) {
        (1, 1) => to[..width].copy_from_slice(near),
        (2, 1) if width > 2 => {
            let at = |x: usize| near[x] as u32;
            for x in 0..width {
                to[2 * x] = if x == 0 { near[0] } else { ((at(x) * 3 + at(x - 1) + 1) >> 2) as u8 };
                to[2 * x + 1] = if x == width - 1 { near[x] } else { ((at(x) * 3 + at(x + 1) + 2) >> 2) as u8 };
            }
        }
        (1, 2) => {
            let bias = 1 + (y % 2) as u16;
            for ((to, near), far) in to.iter_mut().zip(near).zip(far) {
                *to = ((*near as u16 * 3 + *far as u16 + bias) >> 2) as u8;
            }
        }
        (2, 2) if width > 2 => {
            sums.clear();
            sums.extend(near.iter().zip(far).map(|(near, far)| *near as u16 * 3 + *far as u16));
            (to[0], to[2 * width - 1]) = (((sums[0] * 4 + 8) >> 4) as u8, ((sums[width - 1] * 4 + 7) >> 4) as u8);
            // Between the middles of two samples lie two pixels.
            for (to, two) in to[1..2 * width - 1].chunks_exact_mut(2).zip(sums.windows(2)) {
                to[0] = ((two[0] * 3 + two[1] + 7) >> 4) as u8;
                to[1] = ((two[1] * 3 + two[0] + 8) >> 4) as u8;
            }
        }
        _ => {
            for (to, near) in to.chunks_exact_mut(across).zip(near) {
                to.fill(*near);
            }
        }
    }
}

/// Width, height and RGBA.
pub fn decode(data: &[u8]) -> Option<(usize, usize, Vec<u8>)> {
    let mut at = 2;
    let (mut width, mut height, mut progressive) = (0, 0, false);
    let mut components: Vec<Component> = Vec::new();
    let mut quant: [Option<[u16; 64]>; 4] = [None; 4];
    let (mut dc, mut ac): ([Option<Huffman>; 4], [Option<Huffman>; 4]) = Default::default();
    let (mut every, mut jfif, mut adobe, mut scans) = (0usize, false, None, 0);
    let (mut most_h, mut most_v) = (1, 1);
    if data.get(..2)? != [0xFF, 0xD8] {
        return None;
    }
    loop {
        // To the next marker; anything between is skipped.
        while at + 1 < data.len() && !(data[at] == 0xFF && data[at + 1] != 0 && data[at + 1] != 0xFF) {
            at += 1;
        }
        let Some(&marker) = data.get(at + 1) else { break };
        at += 2;
        match marker {
            0xD9 => break,
            0x01 | 0xD0..=0xD8 => continue,
            _ => {}
        }
        let Some(length) = data.get(at..at + 2).map(|b| (b[0] as usize) << 8 | b[1] as usize) else { break };
        let Some(part) = data.get(at + 2..at + length.max(2)) else { break };
        at += length.max(2);
        match marker {
            0xDB => {
                let mut p = part;
                while let Some((&kind, rest)) = p.split_first() {
                    let (wide, to) = (kind >> 4 != 0, quant.get_mut(kind as usize & 15)?);
                    let size = if wide { 128 } else { 64 };
                    let values = rest.get(..size)?;
                    let mut table = [0; 64];
                    for (i, z) in ZIGZAG.iter().enumerate() {
                        table[*z as usize] = if wide { (values[2 * i] as u16) << 8 | values[2 * i + 1] as u16 } else { values[i] as u16 };
                    }
                    *to = Some(table);
                    p = &rest[size..];
                }
            }
            0xC4 => {
                let mut p = part;
                while p.len() >= 17 {
                    let counts = &p[1..17];
                    let n: usize = counts.iter().map(|c| *c as usize).sum();
                    let values = p.get(17..17 + n)?;
                    let tables = if p[0] >> 4 == 0 { &mut dc } else { &mut ac };
                    *tables.get_mut(p[0] as usize & 15)? = Some(Huffman::new(counts, values));
                    p = &p[17 + n..];
                }
            }
            0xDD => every = (*part.first()? as usize) << 8 | *part.get(1)? as usize,
            0xE0 => jfif |= part.starts_with(b"JFIF\0"),
            0xEE if part.starts_with(b"Adobe") => adobe = part.get(11).copied(),
            0xC0..=0xC2 => {
                progressive = marker == 0xC2;
                if part.len() < 6 || part[0] != 8 || !components.is_empty() {
                    return None;
                }
                (height, width) = ((part[1] as usize) << 8 | part[2] as usize, (part[3] as usize) << 8 | part[4] as usize);
                if width == 0 || height == 0 || !matches!(part[5], 1 | 3) {
                    return None;
                }
                for c in part.get(6..6 + 3 * part[5] as usize)?.chunks_exact(3) {
                    let (h, v) = ((c[1] >> 4) as usize, c[1] as usize & 15);
                    if !(1..=4).contains(&h) || !(1..=4).contains(&v) || c[2] > 3 {
                        return None;
                    }
                    (most_h, most_v) = (most_h.max(h), most_v.max(v));
                    components.push(Component { id: c[0], h, v, table: c[2] as usize, blocks: (0, 0), stride: 0, size: (0, 0), data: Vec::new(), quant: None });
                }
                let wide = (width.div_ceil(8 * most_h), height.div_ceil(8 * most_v));
                for c in &mut components {
                    c.size = ((width * c.h).div_ceil(most_h), (height * c.v).div_ceil(most_v));
                    c.blocks = (c.size.0.div_ceil(8), c.size.1.div_ceil(8));
                    c.stride = wide.0 * c.h;
                    c.data = vec![[0; 64]; c.stride * wide.1 * c.v];
                }
            }
            0xC3 | 0xC5..=0xCF => return None,
            0xDA => {
                let n = *part.first()? as usize;
                let spec = part.get(1..4 + 2 * n)?;
                let mut used = Vec::new();
                for c in spec[..2 * n].chunks_exact(2) {
                    let i = components.iter().position(|k| k.id == c[0])?;
                    let k = &mut components[i];
                    if k.quant.is_none() {
                        k.quant = quant[k.table];
                    }
                    used.push((i, dc.get(c[1] as usize >> 4)?.as_ref(), ac.get(c[1] as usize & 15)?.as_ref()));
                }
                let [from, to, bits] = spec[2 * n..] else { return None };
                let scan = if progressive { Scan { from: from as usize, to: to as usize, high: bits as u32 >> 4, low: bits as u32 & 15 } } else { Scan { from: 0, to: 63, high: 0, low: 0 } };
                if scan.to > 63 || scan.from > scan.to || scan.low > 13 || used.is_empty() {
                    return None;
                }
                let mut bits = Bits { data, at, held: 0, count: 0 };
                let (mut last, mut skip) = ([0; 4], 0);
                let alone = used.len() == 1;
                let units = if alone { components[used[0].0].blocks } else { (width.div_ceil(8 * most_h), height.div_ceil(8 * most_v)) };
                for unit in 0..units.0 * units.1 {
                    if every != 0 && unit != 0 && unit % every == 0 {
                        bits.restart();
                        (last, skip) = ([0; 4], 0);
                    }
                    let (x, y) = (unit % units.0, unit / units.0);
                    for (k, (i, dc, ac)) in used.iter().enumerate() {
                        let c = &mut components[*i];
                        let (h, v) = if alone { (1, 1) } else { (c.h, c.v) };
                        for j in 0..h * v {
                            let b = &mut c.data[(y * v + j / h) * c.stride + x * h + j % h];
                            block(&mut bits, b, &scan, progressive, *dc, *ac, last.get_mut(k)?, &mut skip)?;
                        }
                    }
                }
                at = bits.at;
                scans += 1;
            }
            _ => {}
        }
    }
    if scans == 0 {
        return None;
    }

    if components.iter().any(|c| c.quant.is_none() || most_h % c.h != 0 || most_v % c.v != 0) {
        return None;
    }
    // jdapimin.c: `default_decompress_parms`.
    let rgb = components.len() == 3 && !jfif && match adobe { Some(transform) => transform == 0, None => components.iter().map(|c| c.id).eq(*b"RGB") };
    let out = pixels(components, width, height, most_h, most_v, rgb);
    Some((width, height, out))
}

/// From coefficients to RGBA, with what the processor has.
fn pixels(components: Vec<Component>, width: usize, height: usize, most_h: usize, most_v: usize, rgb: bool) -> Vec<u8> {
    #[cfg(target_arch = "x86_64")]
    {
        #[target_feature(enable = "avx2")]
        fn wide(components: Vec<Component>, width: usize, height: usize, most_h: usize, most_v: usize, rgb: bool) -> Vec<u8> { pixels_inner(components, width, height, most_h, most_v, rgb) }
        if std::is_x86_feature_detected!("avx2") {
            // SAFETY: the processor has it.
            return unsafe { wide(components, width, height, most_h, most_v, rgb) };
        }
    }
    pixels_inner(components, width, height, most_h, most_v, rgb)
}

#[inline(always)]
fn pixels_inner(components: Vec<Component>, width: usize, height: usize, most_h: usize, most_v: usize, rgb: bool) -> Vec<u8> {
    // The coefficients go as soon as they are not needed any more.
    let mut planes = Vec::new();
    for c in components {
        let (quant, stride) = (c.quant.unwrap_or([0; 64]), c.stride * 8);
        let mut samples = vec![0; c.data.len() * 64];
        for (blocks, rows) in c.data.chunks_exact(c.stride).zip(samples.chunks_exact_mut(stride * 8)) {
            for (i, b) in blocks.iter().enumerate() {
                idct(b, &quant, &mut rows[i * 8..], stride);
            }
        }
        planes.push((samples, stride, c.size, most_h / c.h, most_v / c.v));
    }
    let mut rows: Vec<Vec<u8>> = planes.iter().map(|plane| vec![0; plane.2.0 * plane.3]).collect();
    let (mut sums, mut out) = (Vec::new(), vec![255; width * height * 4]);
    for (y, to) in out.chunks_exact_mut(width * 4).enumerate() {
        for ((samples, stride, size, across, down), row) in planes.iter().zip(&mut rows) {
            enlarge(samples, *stride, *size, *across, *down, y, &mut sums, row);
        }
        let to = to.chunks_exact_mut(4);
        match &rows[..] {
            [a, b, c] if rgb => to.zip(a).zip(b).zip(c).for_each(|(((to, a), b), c)| to[..3].copy_from_slice(&[*a, *b, *c])),
            [a, b, c] => for (((to, a), b), c) in to.zip(a).zip(b).zip(c) {
                const HALF: i32 = 1 << 15;
                let (a, b, c) = (*a as i32, *b as i32 - 128, *c as i32 - 128);
                let color = [a + ((91881 * c + HALF) >> 16), a + ((-22554 * b - 46802 * c + HALF) >> 16), a + ((116130 * b + HALF) >> 16)];
                to.copy_from_slice(&[color[0].clamp(0, 255) as u8, color[1].clamp(0, 255) as u8, color[2].clamp(0, 255) as u8, 255]);
            },
            [grey, ..] => to.zip(grey).for_each(|(to, grey)| to[..3].fill(*grey)),
            [] => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    /// Pictures of every kind, with the bytes that libjpeg-turbo makes of them; see testdata/jpeg.py.
    #[test]
    fn decodes_as_libjpeg_turbo() {
        let all = include_bytes!("testdata/jpeg.bin");
        let (mut at, mut n) = (0, 0);
        let mut next = |size: usize| { at += size; &all[at - size..at] };
        let word = |b: &[u8]| u32::from_le_bytes(b.try_into().unwrap());
        while let count @ 1.. = word(next(4)) {
            let file = next(count as usize);
            let (width, height, sum) = (word(next(4)), word(next(4)), word(next(4)));
            let (w, h, rgba) = super::decode(file).unwrap_or_else(|| panic!("picture {n}"));
            assert_eq!((w as u32, h as u32), (width, height), "picture {n}");
            // Adler-32 of the RGB.
            let (mut a, mut b) = (1u32, 0u32);
            for v in rgba.chunks_exact(4).flat_map(|p| &p[..3]) {
                a = (a + *v as u32) % 65521;
                b = (b + a) % 65521;
            }
            assert_eq!(b << 16 | a, sum, "picture {n}, {width} by {height}");
            n += 1;
        }
        assert!(n > 30);
    }
}
