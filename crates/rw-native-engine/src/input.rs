//! Names of keys (the pure parts of `engine/web/host/input.js` and `keyArgToScratch` in `imports.js`, which
//! follow scratch-vm's `src/io/keyboard.js`), which of them are down, and the mouse.
//!
//! JavaScript works on UTF-16 units here: half of an emoji is a key name like any other, and the capital of
//! "ß" is "SS".

use crate::host::{self, Cx, Hat, TargetId};
use crate::values::{Mem, MemMut};
use crate::{jsmath, scheduler};
use std::fmt;
use wasmtime::{AsContextMut, Result};

/// Key names longer than one unit, with the code their state has in the runtime's key bytes.
const NAMED: [(&str, u8); 19] = [
    ("any", 0),
    ("space", 32),
    ("left arrow", 128),
    ("up arrow", 129),
    ("right arrow", 130),
    ("down arrow", 131),
    ("enter", 132),
    ("backspace", 133),
    ("delete", 134),
    ("shift", 135),
    ("caps lock", 136),
    ("scroll lock", 137),
    ("control", 138),
    ("escape", 139),
    ("insert", 140),
    ("home", 141),
    ("end", 142),
    ("page up", 143),
    ("page down", 144),
];

/// A Scratch key: a name such as "left arrow", or the text of one character. Small enough to make one each
/// time a "key pressed?" block runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Key {
    /// Index into `NAMED`.
    Named(u8),
    /// At most three units, which is what the longest capital takes ("ΐ"). Those not in use are 0.
    Text { units: [u16; 3], len: u8 },
}

/// What a "key pressed?" block was given. A boolean counts as the text "true" or "false".
#[derive(Clone, Copy, Debug)]
pub enum KeyArg<'a> {
    Number(f64),
    Text(&'a [u16]),
}

impl Key {
    pub const ANY: Key = Key::Named(0);

    fn named(name: &str) -> Key {
        Key::Named(NAMED.iter().position(|(n, _)| *n == name).expect("a key name") as u8)
    }

    fn unit(unit: u16) -> Key { Key::Text { units: [unit, 0, 0], len: 1 } }

    /// `toUpperCase` where the text is one unit long, as the host does before it notes a key as pressed. A key
    /// keeps its case only for the "last key pressed" block.
    pub fn upper(self) -> Key {
        let Key::Text { units: [unit, ..], len: 1 } = self else { return self };
        // Half of a surrogate pair has no capital.
        let Some(c) = char::from_u32(unit as u32) else { return self };
        let (mut units, mut len) = ([0; 3], 0);
        for c in c.to_uppercase() {
            len += c.encode_utf16(&mut units[len..]).len();
        }
        Key::Text { units, len: len as u8 }
    }

    /// The name in UTF-16, as `rt.wasm` keeps text.
    pub fn units(&self) -> impl Iterator<Item = u16> + '_ {
        let (name, text) = match self {
            Key::Named(i) => (NAMED[*i as usize].0, &[][..]),
            Key::Text { units, len } => ("", &units[..*len as usize]),
        };
        name.bytes().map(u16::from).chain(text.iter().copied())
    }
}

impl fmt::Display for Key {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        char::decode_utf16(self.units()).try_for_each(|c| fmt::Write::write_char(f, c.unwrap_or(char::REPLACEMENT_CHARACTER)))
    }
}

/// The key a DOM `KeyboardEvent.key` stands for, in its own case; `None` for a key Scratch does not know.
pub fn dom_key_to_scratch(key: &str) -> Option<Key> {
    let name = match key {
        " " => "space",
        "ArrowLeft" | "Left" => "left arrow",
        "ArrowUp" | "Up" => "up arrow",
        "ArrowRight" | "Right" => "right arrow",
        "ArrowDown" | "Down" => "down arrow",
        "Enter" => "enter",
        "Backspace" => "backspace",
        "Delete" => "delete",
        "Shift" => "shift",
        "CapsLock" => "caps lock",
        "ScrollLock" => "scroll lock",
        "Control" => "control",
        "Escape" => "escape",
        "Insert" => "insert",
        "Home" => "home",
        "End" => "end",
        "PageUp" => "page up",
        "PageDown" => "page down",
        _ => {
            let mut units = key.encode_utf16();
            return units.next().filter(|_| units.next().is_none()).map(Key::unit);
        }
    };
    Some(Key::named(name))
}

/// Where the state of a key is in the runtime's key bytes. 0 is that of "any", and of every key without a
/// place of its own, whose state only the host knows.
pub fn key_index(key: Key) -> u8 {
    match key {
        Key::Named(i) => NAMED[i as usize].1,
        Key::Text { len: 0, .. } => 0,
        Key::Text { units: [unit, ..], .. } => match unit {
            0x0D => 132,
            0x1B => 139,
            _ => match Key::unit(unit).upper() {
                Key::Text { units: [upper, ..], .. } => u8::try_from(upper).unwrap_or(0),
                Key::Named(_) => 0,
            },
        },
    }
}

/// The key a "key pressed?" block asks about.
pub fn key_arg_to_scratch(arg: KeyArg) -> Key {
    let first = match arg {
        // Numbers are character codes where they are those of a digit, some punctuation or a capital.
        KeyArg::Number(n) if (48.0..=90.0).contains(&n) => return Key::unit(n as u16),
        KeyArg::Number(32.0) => return Key::named("space"),
        KeyArg::Number(37.0) => return Key::named("left arrow"),
        KeyArg::Number(38.0) => return Key::named("up arrow"),
        KeyArg::Number(39.0) => return Key::named("right arrow"),
        KeyArg::Number(40.0) => return Key::named("down arrow"),
        KeyArg::Number(n) => first_of_number(n),
        KeyArg::Text(text) => {
            if text.len() > 1 {
                if let Some(i) = NAMED.iter().position(|(name, _)| text.iter().copied().eq(name.bytes().map(u16::from))) {
                    return Key::Named(i as u8);
                }
            }
            match text.first() {
                Some(unit) => *unit,
                None => return Key::Text { units: [0; 3], len: 0 },
            }
        }
    };
    match first {
        0x20 => Key::named("space"),
        0x0D => Key::named("enter"),
        0x1B => Key::named("escape"),
        unit => Key::unit(unit).upper(),
    }
}

/// The first character of `String(n)`.
fn first_of_number(n: f64) -> u16 {
    // The first significant digit, of the shortest text that reads back as the same number.
    struct First(Option<u8>);
    impl fmt::Write for First {
        fn write_str(&mut self, s: &str) -> fmt::Result {
            self.0 = self.0.or(s.bytes().next());
            Ok(())
        }
    }
    let first = if n.is_nan() {
        b'N'
    } else if n < 0.0 {
        b'-'
    } else if n.is_infinite() {
        b'I'
    } else if n < 1.0 && (n == 0.0 || n >= 1e-6) {
        b'0'
    } else {
        let mut first = First(None);
        let _ = fmt::Write::write_fmt(&mut first, format_args!("{n:e}"));
        first.0.unwrap_or(b'0')
    };
    first as u16
}

#[cfg(test)]
mod tests {
    use super::*;

    fn arg(text: &str) -> String { key_arg_to_scratch(KeyArg::Text(&text.encode_utf16().collect::<Vec<_>>())).to_string() }
    fn number(n: f64) -> String { key_arg_to_scratch(KeyArg::Number(n)).to_string() }
    fn dom(key: &str) -> String { dom_key_to_scratch(key).map_or(String::new(), |key| key.to_string()) }
    fn text(units: &[u16]) -> Key {
        let mut all = [0; 3];
        all[..units.len()].copy_from_slice(units);
        Key::Text { units: all, len: units.len() as u8 }
    }

    #[test]
    fn dom_keys() {
        for (key, scratch) in [
            (" ", "space"),
            ("ArrowLeft", "left arrow"),
            ("Up", "up arrow"),
            ("ArrowRight", "right arrow"),
            ("Down", "down arrow"),
            ("Enter", "enter"),
            ("CapsLock", "caps lock"),
            ("PageDown", "page down"),
            ("a", "a"),
            ("A", "A"),
            ("ß", "ß"),
            ("手", "手"),
            ("\r", "\r"),
            // Not keys of Scratch: modifiers, input methods, anything of two units.
            ("", ""),
            ("Alt", ""),
            ("Dead", ""),
            ("space", ""),
            ("😀", ""),
            ("e\u{301}", ""),
        ] {
            assert_eq!(dom(key), scratch, "{key:?}");
        }
    }

    #[test]
    fn capitals_are_those_of_javascript() {
        let upper = |c: char| dom_key_to_scratch(&c.to_string()).unwrap().upper().to_string();
        for (c, capital) in [('a', "A"), ('é', "É"), ('ß', "SS"), ('ŉ', "ʼN"), ('ΐ', "Ι\u{308}\u{301}"), ('ﬃ', "FFI"), ('ÿ', "Ÿ"), ('µ', "Μ"), ('ı', "I"), ('ſ', "S"), ('ǆ', "Ǆ"), ('手', "手")] {
            assert_eq!(upper(c), capital);
        }
        assert_eq!(dom_key_to_scratch("ArrowLeft").unwrap().upper(), Key::named("left arrow"));
    }

    #[test]
    fn indexes() {
        for (key, index) in [("ArrowLeft", 128), ("PageDown", 144), (" ", 32), ("a", 65), ("A", 65), ("5", 53), ("é", 201), ("ÿ", 0), ("µ", 0), ("ß", 83), ("ſ", 83), ("÷", 247), ("手", 0), ("\r", 132), ("\u{1b}", 139)] {
            assert_eq!(key_index(dom_key_to_scratch(key).unwrap()), index, "{key:?}");
        }
        assert_eq!(key_index(Key::ANY), 0);
        assert_eq!(key_index(text(&[])), 0);
        assert_eq!(key_index(text(&[83, 83])), 83);
        assert_eq!(key_index(text(&[0xD83D])), 0);
    }

    #[test]
    fn block_arguments() {
        for (value, key) in [
            ("any", "any"),
            ("space", "space"),
            ("page down", "page down"),
            ("a", "A"),
            ("abc", "A"),
            // Names have one spelling; others count by their first character.
            ("Space", "S"),
            ("Any", "A"),
            ("left arrow ", "L"),
            (" ", "space"),
            ("  x", "space"),
            ("\r\n", "enter"),
            ("\n", "\n"),
            ("\u{1b}[", "escape"),
            ("", ""),
            ("65", "6"),
            ("ß", "SS"),
            ("ßa", "SS"),
            ("true", "T"),
        ] {
            assert_eq!(arg(value), key, "{value:?}");
        }
        // Half of an emoji matches no key.
        assert_eq!(key_arg_to_scratch(KeyArg::Text(&[0xD83D, 0xDE00])), text(&[0xD83D]));
    }

    #[test]
    fn number_arguments() {
        for (value, key) in [
            (48.0, "0"),
            (65.0, "A"),
            (65.9, "A"),
            (90.0, "Z"),
            (90.5, "9"),
            (47.9, "4"),
            (32.0, "space"),
            (32.5, "3"),
            (37.0, "left arrow"),
            (38.0, "up arrow"),
            (39.0, "right arrow"),
            (40.0, "down arrow"),
            (13.0, "1"),
            (0.0, "0"),
            (-0.0, "0"),
            (7.0, "7"),
            (97.0, "9"),
            (-65.0, "-"),
            (0.5, "0"),
            (0.000001, "0"),
            (0.00000099, "9"),
            (5e-324, "5"),
            (1e21, "1"),
            (f64::MAX, "1"),
            (299999999999999999.0, "3"),
            (f64::NAN, "N"),
            (f64::INFINITY, "I"),
            (f64::NEG_INFINITY, "-"),
        ] {
            assert_eq!(number(value), key, "{value}");
        }
    }
}

/// Which keys are down and where the pointer is (`engine/web/host/input.js`).
#[derive(Default)]
pub struct Input {
    keys: Vec<Key>,
    /// As the "last key pressed" block gives it.
    pub last: Option<Key>,
    /// The stage pixel under the pointer, which may lie off the stage. scratch-vm leaves an unmoved pointer in
    /// the top left corner here, though the mouse x and y blocks report 0.
    pub pointer: (f64, f64),
    down: bool,
    drag: Option<TargetId>,
    drag_moved: bool,
}

impl Input {
    pub fn new(width: f64, height: f64) -> Input { Input { pointer: (-width / 2.0, height / 2.0), ..Input::default() } }
    pub fn is_down(&self, key: Key) -> bool { if key == Key::ANY { !self.keys.is_empty() } else { self.keys.contains(&key) } }
}

/// A key as the browser names it went down or up.
pub fn key(cx: &mut Cx, name: &str, down: bool) -> Result<()> {
    let Some(cased) = dom_key_to_scratch(name) else { return Ok(()) };
    let key = cased.upper();
    let (m, h) = host::split(cx);
    let keys = &mut h.input.keys;
    keys.retain(|k| *k != key);
    if down {
        keys.push(key);
    }
    let table = h.io + host::io::KEYS;
    let index = key_index(key) as u32;
    if index != 0 {
        m[(table + index) as usize] = down as u8;
    }
    m[table as usize] = !keys.is_empty() as u8;
    if down {
        h.input.last = Some(cased);
        for name in [key, Key::ANY] {
            if let Some(starts) = cx.data().hat_named(Hat::Key, &name.to_string()) {
                scheduler::start(cx, starts, None, None)?;
            }
        }
    }
    Ok(())
}

/// The pointer moved, in Scratch coordinates; `down` where a button changed or may have.
pub fn mouse(cx: &mut Cx, x: f64, y: f64, down: Option<bool>) -> Result<()> {
    let (width, height) = (cx.data().width, cx.data().height);
    // The canvas position that this is, and back, as the browser host has it.
    let (cx_, cy) = ((x / width + 0.5) * width, (-y / height + 0.5) * height);
    {
        let (m, h) = host::split(cx);
        h.input.pointer = ((width * ((cx_ / width) - 0.5)).floor(), (height * (0.5 - (cy / height))).ceil());
        let clamp = |v: f64, half: f64| v.max(-half).min(half);
        let raw = (clamp(width * ((cx_ / width) - 0.5), width / 2.0), clamp(-height * ((cy / height) - 0.5), height / 2.0));
        let limits = Mem(m).i32(h.io + host::io::MISC_LIMITS) != 0;
        let round = |v: f64| if limits { jsmath::js_round(v) } else { jsmath::js_round(v * 1000.0) / 1000.0 };
        let mut m = MemMut(m);
        m.set_f64(h.io + host::io::MOUSE_X, round(raw.0));
        m.set_f64(h.io + host::io::MOUSE_Y, round(raw.1));
    }
    if let Some(down) = down {
        let (m, h) = host::split(cx);
        MemMut(m).set_i32(h.io + host::io::MOUSE_DOWN, down as i32);
        let before = std::mem::replace(&mut h.input.down, down);
        if before != down && cx_ > 0.0 && cx_ < width && cy > 0.0 && cy < height {
            let picked = host::pick(cx);
            let draggable = host::i32_of(cx, picked, host::at::DRAGGABLE) & 1 != 0;
            let h = cx.data_mut();
            let mut clicked = None;
            if down {
                match h.targets.get_mut(picked) {
                    Some(target) if draggable && !target.is_stage => {
                        target.dragging = true;
                        h.input.drag = Some(picked);
                        h.input.drag_moved = false;
                        host::know(cx, picked);
                    }
                    _ => clicked = Some(picked),
                }
            } else if let Some(dragged) = h.input.drag.take() {
                if let Some(target) = h.targets.get_mut(dragged) {
                    target.dragging = false;
                    let word = target.ptr + host::at::DRAGGABLE;
                    let (m, _) = host::split(cx);
                    let mut m = MemMut(m);
                    m.set_i32(word, m.i32(word) & 1);
                }
                let h = cx.data_mut();
                clicked = (!h.input.drag_moved && picked == dragged).then_some(dragged);
            }
            // The runtime reads it there: no block moves a sprite that is being dragged.
            let (m, h) = host::split(cx);
            if let Some(target) = h.targets.get(picked) {
                MemMut(m).set_i32(target.ptr + host::at::DRAGGABLE, draggable as i32 | (target.dragging as i32) << 1);
            }
            if let (Some(target), Some(starts)) = (clicked, cx.data().hat(Hat::Click)) {
                scheduler::start(cx, starts, Some(target), None)?;
            }
        }
    }
    // Dragging moves the sprite whatever its scripts do.
    let Some(id) = cx.data().input.drag else { return Ok(()) };
    let Some(ptr) = cx.data().targets.get(id).map(|t| t.ptr) else { return Ok(()) };
    let at = cx.data().io;
    let mouse = (host::mem(cx).f64(at + host::io::MOUSE_X), host::mem(cx).f64(at + host::io::MOUSE_Y));
    if (host::f64_of(cx, id, host::at::X), host::f64_of(cx, id, host::at::Y)) != mouse {
        cx.data_mut().input.drag_moved = true;
    }
    let goto = cx.data().wasm().goto_forced.clone();
    goto.call(cx.as_context_mut(), (ptr as i32, mouse.0, mouse.1))
}

// What `mouse` does with a button, in single steps: a replay has rules of its own for when a sprite is dragged.

/// A button went down or up. Answers whether that is new.
pub fn button(cx: &mut Cx, down: bool) -> bool {
    let (m, h) = host::split(cx);
    MemMut(m).set_i32(h.io + host::io::MOUSE_DOWN, down as i32);
    std::mem::replace(&mut h.input.down, down) != down
}

/// Starts what waits for a click on the sprite under the pointer: as the button goes down, or up for one that can be dragged.
pub fn click(cx: &mut Cx, down: bool) -> Result<()> {
    let picked = host::pick(cx);
    let draggable = host::i32_of(cx, picked, host::at::DRAGGABLE) & 1 != 0;
    match cx.data().hat(Hat::Click) {
        Some(starts) if draggable != down => scheduler::start(cx, starts, Some(picked), None),
        _ => Ok(()),
    }
}

/// The sprite under the pointer, which comes to the front and is dragged from now on, if it can be.
pub fn grab(cx: &mut Cx) -> Option<TargetId> {
    let picked = host::pick(cx);
    if host::i32_of(cx, picked, host::at::DRAGGABLE) & 1 == 0 || cx.data().targets.get(picked).is_none_or(|t| t.is_stage) {
        return None;
    }
    host::layer(cx, picked, 0, 0.0);
    set_dragging(cx, picked, true);
    Some(picked)
}

pub fn set_dragging(cx: &mut Cx, id: TargetId, dragging: bool) {
    let (m, h) = host::split(cx);
    let Some(target) = h.targets.get_mut(id) else { return };
    target.dragging = dragging;
    let (word, mut m) = (target.ptr + host::at::DRAGGABLE, MemMut(m));
    m.set_i32(word, m.i32(word) & 1 | (dragging as i32) << 1);
    host::know(cx, id);
}
