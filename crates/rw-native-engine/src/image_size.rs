//! Sizes of costume files without decoding them (`engine/web/render/image-size.js`).

/// Width and height in pixels, or in the units of an SVG's root element.
pub fn measure(bytes: &[u8], format: &str) -> Option<(f64, f64)> {
    if format.eq_ignore_ascii_case("svg") { svg(bytes) } else { bitmap(bytes) }
}

fn bitmap(b: &[u8]) -> Option<(f64, f64)> {
    let be16 = |i: usize| Some(((*b.get(i)? as u32) << 8 | *b.get(i + 1)? as u32) as f64);
    let be32 = |i: usize| Some(u32::from_be_bytes(b.get(i..i + 4)?.try_into().ok()?) as f64);
    let le16 = |i: usize| Some(((*b.get(i + 1)? as u32) << 8 | *b.get(i)? as u32) as f64);
    if b.starts_with(b"\x89PNG") {
        return Some((be32(16)?, be32(20)?));
    }
    if b.starts_with(b"GIF8") {
        return Some((le16(6)?, le16(8)?));
    }
    if b.starts_with(&[0xFF, 0xD8]) {
        let mut at = 2;
        while at + 9 < b.len() {
            if b[at] != 0xFF {
                return None;
            }
            let marker = b[at + 1];
            if marker == 0xFF {
                at += 1;
                continue;
            }
            // Start-of-frame markers; C4, C8 and CC are something else.
            if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
                return Some((be16(at + 7)?, be16(at + 5)?));
            }
            at += 2 + be16(at + 2)? as usize;
        }
    }
    None
}

fn svg(bytes: &[u8]) -> Option<(f64, f64)> {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(8192)]);
    let start = head.find("<svg")?;
    let tag = &head[start..start + head[start..].find('>')?];
    let attr = |name: &str| -> Option<&str> {
        let mut from = 0;
        while let Some(i) = tag[from..].find(name) {
            let at = from + i;
            from = at + name.len();
            let rest = tag[from..].trim_start();
            if !tag[..at].ends_with(|c: char| c.is_whitespace()) || !rest.starts_with('=') {
                continue;
            }
            let rest = rest[1..].trim_start();
            let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
            return rest[1..].split(quote).next();
        }
        None
    };
    let length = |s: &str| s.trim().trim_end_matches("px").trim().parse::<f64>().ok().filter(|v| *v > 0.0);
    if let (Some(w), Some(h)) = (attr("width").and_then(length), attr("height").and_then(length)) {
        return Some((w, h));
    }
    let v: Vec<f64> = attr("viewBox")?.split(|c: char| c == ',' || c.is_whitespace()).filter(|s| !s.is_empty()).filter_map(|s| s.parse().ok()).collect();
    (v.len() == 4 && v[2] > 0.0 && v[3] > 0.0).then(|| (v[2], v[3]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_sizes() {
        assert_eq!(measure(b"<svg version='1' width=\"12.5\" height='7px' viewBox='0 0 1 1'>", "svg"), Some((12.5, 7.0)));
        assert_eq!(measure(b"<?xml?><svg viewBox=\"0,0,96 100\">", "svg"), Some((96.0, 100.0)));
        assert_eq!(measure(b"<svg stroke-width='3'>", "svg"), None);
        let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        png.extend([0, 0, 1, 0, 0, 0, 0, 9]);
        assert_eq!(measure(&png, "png"), Some((256.0, 9.0)));
        assert_eq!(measure(b"nothing", "png"), None);
    }
}
