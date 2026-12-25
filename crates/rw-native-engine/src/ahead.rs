//! Answers to "touching color?" for the next places of a small sprite.
//!
//! Projects that read a picture move a small sprite by the same step again and again and ask for a color each time. The runtime
//! (`rt_saw`) can answer without the host where it finds the colors under the sprite in its memory, as long as nothing else on
//! the stage has changed; it looks after that itself, but for what `forget` is for. After two equal steps in a scene that stays as
//! it is, the colors at the next places are put there too. As `_lookAhead` in engine/web/render/index.js.

use crate::host::{Cx, split};
use crate::inject::ctl;
use crate::render::ColorQuery;
use crate::values::{Mem, MemMut};
use wasmtime::{AsContextMut, Result};

/// The block of `rt_look`, as in rt.blood.
pub mod look {
    pub const VALID: u32 = 0;
    pub const MASK: u32 = 8;
    /// How many targets there are, their addresses, and how they looked, with room for one more: the one that asks.
    pub const COUNT: u32 = 12;
    pub const LIST: u32 = 16;
    pub const WORDS: u32 = 20;
    /// How many colors are under the sprite, and those.
    pub const SEEN: u32 = 24;
    pub const ASKED: u32 = 28;
    pub const ASKED_MASK: u32 = 32;
    pub const COLORS: u32 = 40;
    /// Places in advance, how many, and the next one.
    pub const PLACES: u32 = 296;
    pub const READY: u32 = 300;
    pub const USED: u32 = 304;

    /// Bytes for how a target looks.
    pub const LOOK: u32 = 112;
    /// Bytes of a place: where it is, how many colors there are, and those.
    pub const PLACE: u32 = 280;
    pub const PLACE_SEEN: u32 = 16;
    pub const PLACE_COLORS: u32 = 24;
}

/// So many places are looked at in advance at most.
const MOST: usize = 64;

#[derive(Default)]
pub struct Ahead {
    /// The scene and `ctl::LAYERS` that the runtime knows.
    scene: Option<(u32, u32)>,
    /// `Renderer::changes` when it was told.
    changes: u32,
    list: u32,
    words: u32,
    room: usize,
    places: u32,
    /// The sprite that asked last, where it was and how it had come there, and the step that has proved right.
    target: u32,
    at: (f64, f64),
    step: (f64, f64),
    usual: (f64, f64),
    /// How many places to look at.
    size: usize,
    /// So many times nothing of it was used, and so many questions go by until the next try.
    misses: u32,
    rest: u32,
    seen: Vec<u32>,
    ends: Vec<usize>,
}

/// What the runtime knows no longer holds.
pub fn forget(cx: &mut Cx) {
    let (m, h) = split(cx);
    MemMut(m).set_u32(h.look() + look::VALID, 0);
}

/// After a question that may have given a costume another picture.
pub fn forget_if_changed(cx: &mut Cx) {
    if cx.data().renderer.changes() != cx.data().ahead.changes {
        forget(cx);
    }
}

/// Where the sprite will be next, if it goes on as before. The first place is the one where it is.
fn next_places(a: &mut Ahead, m: &Mem, block: u32, target: u32) -> Vec<(f64, f64)> {
    let here = (m.f64(target), m.f64(target + 8));
    let (ready, used) = (m.u32(block + look::READY), m.u32(block + look::USED));
    let mut places = vec![here];
    if a.target != target {
        (a.target, a.at, a.step, a.usual, a.size, a.misses, a.rest) = (target, here, (0.0, 0.0), (0.0, 0.0), 4, 0, 0);
        return places;
    }
    if used > 0 {
        let last = a.places + (used - 1) * look::PLACE;
        a.at = (m.f64(last), m.f64(last + 8));
        a.usual = a.step;
        a.size = if used == ready { (a.size * 2).min(MOST) } else { (used as usize).max(4) };
        a.misses = 0;
    } else if ready > 0 {
        a.rest = 4 << a.misses.min(8);
        a.misses += 1;
    }
    let step = (here.0 - a.at.0, here.1 - a.at.1);
    if step == (0.0, 0.0) {
        return places;
    }
    let usual = step == a.step || step == a.usual;
    (a.at, a.step) = (here, step);
    if !usual {
        return places;
    }
    if a.rest > 0 {
        a.rest -= 1;
        return places;
    }
    let mut at = here;
    places.extend((0..a.size).map(|_| {
        at = (at.0 + step.0, at.1 + step.1);
        at
    }));
    places
}

/// After the renderer has answered this question of `target`: tells the runtime what it needs for the next ones.
pub fn look_ahead(cx: &mut Cx, target: u32, (color, mask): (u32, u32)) -> Result<()> {
    let block = cx.data().look();
    let Some(scene) = cx.data().renderer.settled() else { return Ok(()) };
    let (alloc, free) = (cx.data().wasm().alloc.clone(), cx.data().wasm().free.clone());
    let Some(keep) = cx.data().wasm().look_keep.clone() else { return Ok(()) };
    let (m, h) = split(cx);
    let known = (scene, Mem(m).u32(h.threads.ctl + ctl::LAYERS));
    let count = h.pointers.1.len();
    let (all, room) = (h.ahead.scene != Some(known), h.ahead.room);
    if count > room {
        if room > 0 {
            let (list, words) = (cx.data().ahead.list, cx.data().ahead.words);
            free.call(cx.as_context_mut(), list as i32)?;
            free.call(cx.as_context_mut(), words as i32)?;
        }
        let room = count * 2;
        let list = alloc.call(cx.as_context_mut(), room as i32 * 4)? as u32;
        let words = alloc.call(cx.as_context_mut(), (room as u32 + 1) as i32 * look::LOOK as i32)? as u32;
        let a = &mut cx.data_mut().ahead;
        (a.list, a.words, a.room) = (list, words, room);
    }
    if cx.data().ahead.places == 0 {
        cx.data_mut().ahead.places = alloc.call(cx.as_context_mut(), MOST as i32 * look::PLACE as i32)? as u32;
    }
    if all {
        let (m, h) = split(cx);
        let mut m = MemMut(m);
        for (i, target) in h.pointers.1.iter().enumerate() {
            m.set_u32(h.ahead.list + i as u32 * 4, *target);
        }
        for (word, value) in [(look::COUNT, count as u32), (look::LIST, h.ahead.list), (look::WORDS, h.ahead.words), (look::PLACES, h.ahead.places)] {
            m.set_u32(block + word, value);
        }
        h.ahead.scene = Some(known);
    }
    keep.call(cx.as_context_mut(), (target as i32, all as i32))?;

    let (m, h) = split(cx);
    let mut a = std::mem::take(&mut h.ahead);
    let places = next_places(&mut a, &Mem(m), block, target);
    (a.seen.clear(), a.ends.clear());
    let query = ColorQuery { cmd: 0, target, color, mask: (mask != u32::MAX).then_some(mask), targets: &h.pointers.1 };
    h.renderer.ahead(m, &query, &places, &mut a.seen, &mut a.ends);
    a.changes = h.renderer.changes();
    let mut m = MemMut(m);
    let mut from = 0;
    for (k, &end) in a.ends.iter().enumerate() {
        let (count, colors) = if k == 0 {
            (block + look::SEEN, block + look::COLORS)
        } else {
            let place = a.places + (k as u32 - 1) * look::PLACE;
            m.set_f64(place, places[k].0);
            m.set_f64(place + 8, places[k].1);
            (place + look::PLACE_SEEN, place + look::PLACE_COLORS)
        };
        m.set_u32(count, (end - from) as u32);
        for (i, color) in a.seen[from..end].iter().enumerate() {
            m.set_u32(colors + i as u32 * 4, *color);
        }
        from = end;
    }
    m.set_u32(block + look::READY, a.ends.len().saturating_sub(1) as u32);
    m.set_u32(block + look::USED, 0);
    m.set_u32(block + look::MASK, mask);
    m.set_u32(block + look::VALID, !a.ends.is_empty() as u32);
    cx.data_mut().ahead = a;
    Ok(())
}
