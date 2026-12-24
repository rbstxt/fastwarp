//! Text functions of the runtime again, with the processor's vector instructions.
//!
//! WebAssembly has vectors of 16 bytes and no way to jump on one of them quickly; a search through a long text
//! is several times faster with AVX2 or NEON. What stands here answers the usual cases and leaves the others to the
//! runtime's own function, so it need not know all of JavaScript's rules for upper and lower case.
//!
//! Compiled code calls these directly (direct.rs). They read the runtime's memory, which never moves
//! (`memory_may_move` in engine.rs).

use crate::direct::FuncRef;
use crate::host::Host;
use crate::values::{PAYLOAD_MASK, STRING_TAG, TAG_MASK};
use wasmtime::{Func, Linker, Memory, Result, Store};

/// The context of a function that replaces another one.
#[repr(C)]
struct Over {
    memory: *const u8,
    original: FuncRef,
}

/// What the runtime exports, where its place is taken by a function from here.
pub fn define(linker: &mut Linker<Host>, store: &mut Store<Host>, memory: Memory, contains_func: Option<Func>) -> Result<()> {
    if let Some(func) = contains_func.filter(|f| f.typed::<(i64, i64), i32>(&*store).is_ok() && crate::direct::usable() && usable()) {
        let mut records = std::mem::take(&mut store.data_mut().leaves);
        let memory = memory.data_ptr(&*store).cast_const();
        // SAFETY: the type was checked. `contains` stays in registers, and neither traps nor panics. The original
        // may trap, which leaves this frame without returning; it holds nothing that has to be dropped.
        let func = unsafe { records.replace(&mut *store, func, contains as *const (), |original| Over { memory, original }) };
        store.data_mut().leaves = records;
        linker.define(&mut *store, "rt", "rt_contains", func)?;
    }
    Ok(())
}

/// Whether `contains` can run here.
fn usable() -> bool {
    #[cfg(target_arch = "x86_64")]
    return std::is_x86_feature_detected!("avx2");
    #[cfg(not(target_arch = "x86_64"))]
    cfg!(target_arch = "aarch64")
}

/// The text of a string value.
///
/// # Safety
/// `bits` is a value that the runtime made, and `memory` its memory.
unsafe fn units<'a>(memory: *const u8, bits: i64) -> Option<&'a [u16]> {
    if bits as u64 & TAG_MASK != STRING_TAG {
        return None;
    }
    // SAFETY: a string has a header of 16 bytes: length, flags, number. The text follows, or its address does.
    unsafe {
        let header = memory.add((bits as u64 & PAYLOAD_MASK) as usize);
        let word = |at: usize| header.add(at).cast::<u32>().read_unaligned();
        let text = if word(4) & 0x100 != 0 { memory.add(word(16) as usize) } else { header.add(16) };
        text.cast::<u16>().is_aligned().then(|| std::slice::from_raw_parts(text.cast(), word(0) as usize))
    }
}

/// # Safety
/// The context is the one made in `define`, for a processor with the vectors that `search` needs; the values come
/// from compiled code.
#[inline]
unsafe fn look(over: *const Over, text: i64, part: i64) -> Option<bool> {
    // SAFETY: as above.
    unsafe {
        let memory = (*over).memory;
        search(units(memory, text)?, units(memory, part)?)
    }
}

/// `rt_contains(text, part)`: whether the text contains the part, upper and lower case being the same.
#[cfg(target_arch = "x86_64")]
extern "sysv64" fn contains(over: *const Over, caller: crate::direct::Context, text: i64, part: i64) -> i32 {
    // SAFETY: called as `look` asks. The original has the same type and gets what it would have got.
    unsafe {
        if let Some(found) = look(over, text, part) {
            return found as i32;
        }
        let original: extern "sysv64" fn(crate::direct::Context, crate::direct::Context, i64, i64) -> i32 = std::mem::transmute((*over).original.wasm_call);
        original((*over).original.context, caller, text, part)
    }
}

/// The same for ARM, where the arguments are in x2 to x5 and the answer belongs into w2 (direct.rs). The original is
/// jumped to, as if it had been called itself.
#[cfg(target_arch = "aarch64")]
#[unsafe(naked)]
unsafe extern "C" fn contains() {
    /// 2: ask the original.
    extern "C" fn look_here(over: *const Over, text: i64, part: i64) -> u32 {
        // SAFETY: called as `look` asks.
        unsafe { look(over, text, part) }.map_or(2, u32::from)
    }
    std::arch::naked_asm!(
        "stp x29, x30, [sp, #-48]!",
        "mov x29, sp",
        "stp x2, x3, [sp, #16]",
        "stp x4, x5, [sp, #32]",
        "mov x0, x2",
        "mov x1, x4",
        "mov x2, x5",
        "bl {look}",
        "cmp w0, #2",
        "b.eq 2f",
        "mov w2, w0",
        "ldp x29, x30, [sp], #48",
        "ret",
        "2:",
        "ldp x9, x3, [sp, #16]",
        "ldp x4, x5, [sp, #32]",
        "ldp x29, x30, [sp], #48",
        "ldr x16, [x9, #{code}]",
        "ldr x2, [x9, #{context}]",
        "br x16",
        look = sym look_here,
        code = const std::mem::offset_of!(Over, original) + std::mem::offset_of!(FuncRef, wasm_call),
        context = const std::mem::offset_of!(Over, original) + std::mem::offset_of!(FuncRef, context),
    )
}

#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
fn contains() {}

/// Longer parts are left to the runtime.
const LONGEST: usize = 256;

/// Lower case for a character whose lower case is known here to be one unit: ASCII, and from the CJK radicals
/// to the Vai syllables, among them kana and Chinese characters, where there is no case.
#[inline(always)]
fn fold(unit: u16) -> Option<u16> {
    match unit {
        0x41..=0x5A => Some(unit | 0x20),
        ..0x80 | 0x2E80..=0xA63F => Some(unit),
        _ => None,
    }
}

/// Sixteen units at a time.
#[cfg(target_arch = "x86_64")]
mod vector {
    use std::arch::x86_64::*;

    pub type Units = __m256i;
    /// Each unit has so many bits in what `mask` gives.
    pub const BITS: usize = 2;

    #[inline]
    #[target_feature(enable = "avx2")]
    pub fn splat(unit: u16) -> Units { _mm256_set1_epi16(unit as i16) }
    #[inline]
    #[target_feature(enable = "avx2")]
    pub fn load(from: &[u16; 16]) -> Units {
        // SAFETY: as long as a vector; it need not be aligned.
        unsafe { _mm256_loadu_si256(from.as_ptr().cast()) }
    }
    #[inline]
    #[target_feature(enable = "avx2")]
    pub fn of([a, b, c, d]: [u64; 4]) -> Units { _mm256_set_epi64x(d as i64, c as i64, b as i64, a as i64) }
    #[inline]
    #[target_feature(enable = "avx2")]
    pub fn and(a: Units, b: Units) -> Units { _mm256_and_si256(a, b) }
    #[inline]
    #[target_feature(enable = "avx2")]
    pub fn equal(a: Units, b: Units) -> Units { _mm256_cmpeq_epi16(a, b) }
    /// One bit for each unit that is all ones.
    #[inline]
    #[target_feature(enable = "avx2")]
    pub fn mask(a: Units) -> u64 { (_mm256_movemask_epi8(a) as u32 & 0x5555_5555) as u64 }
    #[inline]
    #[target_feature(enable = "avx2")]
    pub fn all(a: Units) -> bool { _mm256_movemask_epi8(a) == -1 }
    #[inline]
    #[target_feature(enable = "avx2")]
    pub fn or(a: Units, b: Units) -> Units { _mm256_or_si256(a, b) }
    /// All ones for each unit that `fold` knows.
    #[inline]
    #[target_feature(enable = "avx2")]
    pub fn known(x: Units) -> Units {
        let ascii = _mm256_cmpeq_epi16(_mm256_srli_epi16::<7>(x), _mm256_setzero_si256());
        let over = _mm256_subs_epu16(_mm256_sub_epi16(x, _mm256_set1_epi16(0x2E80)), _mm256_set1_epi16((0xA63Fu16 - 0x2E80) as i16));
        _mm256_or_si256(ascii, _mm256_cmpeq_epi16(over, _mm256_setzero_si256()))
    }
}

/// The same for ARM, as two vectors of eight.
#[cfg(target_arch = "aarch64")]
mod vector {
    use std::arch::aarch64::*;

    pub type Units = [uint16x8_t; 2];
    pub const BITS: usize = 4;

    #[inline]
    #[target_feature(enable = "neon")]
    pub fn splat(unit: u16) -> Units { [vdupq_n_u16(unit); 2] }
    #[inline]
    #[target_feature(enable = "neon")]
    pub fn load(from: &[u16; 16]) -> Units {
        // SAFETY: as long as two vectors.
        unsafe { [vld1q_u16(from.as_ptr()), vld1q_u16(from.as_ptr().add(8))] }
    }
    #[inline]
    #[target_feature(enable = "neon")]
    pub fn of([a, b, c, d]: [u64; 4]) -> Units {
        [vreinterpretq_u16_u64(vcombine_u64(vcreate_u64(a), vcreate_u64(b))), vreinterpretq_u16_u64(vcombine_u64(vcreate_u64(c), vcreate_u64(d)))]
    }
    #[inline]
    #[target_feature(enable = "neon")]
    pub fn and(a: Units, b: Units) -> Units { [vandq_u16(a[0], b[0]), vandq_u16(a[1], b[1])] }
    #[inline]
    #[target_feature(enable = "neon")]
    pub fn equal(a: Units, b: Units) -> Units { [vceqq_u16(a[0], b[0]), vceqq_u16(a[1], b[1])] }
    #[inline]
    #[target_feature(enable = "neon")]
    pub fn mask(a: Units) -> u64 {
        // A byte for each unit, then four bits of each of these.
        let bytes = vreinterpretq_u16_u8(vuzp1q_u8(vreinterpretq_u8_u16(a[0]), vreinterpretq_u8_u16(a[1])));
        vget_lane_u64::<0>(vreinterpret_u64_u8(vshrn_n_u16::<4>(bytes))) & 0x1111_1111_1111_1111
    }
    #[inline]
    #[target_feature(enable = "neon")]
    pub fn all(a: Units) -> bool { vminvq_u16(vandq_u16(a[0], a[1])) == u16::MAX }
    #[inline]
    #[target_feature(enable = "neon")]
    pub fn or(a: Units, b: Units) -> Units { [vorrq_u16(a[0], b[0]), vorrq_u16(a[1], b[1])] }
    #[inline]
    #[target_feature(enable = "neon")]
    pub fn known(x: Units) -> Units {
        let one = |x| vorrq_u16(vcltq_u16(x, vdupq_n_u16(0x80)), vcleq_u16(vsubq_u16(x, vdupq_n_u16(0x2E80)), vdupq_n_u16(0xA63F - 0x2E80)));
        [one(x[0]), one(x[1])]
    }
}

/// `None` when a character is there whose lower case is not known here and might matter.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
#[cfg_attr(target_arch = "x86_64", target_feature(enable = "avx2"))]
#[cfg_attr(target_arch = "aarch64", target_feature(enable = "neon"))]
fn search(text: &[u16], part: &[u16]) -> Option<bool> {
    let size = part.len();
    if size == 0 || size > LONGEST || size > text.len() {
        return None;
    }
    // One character in a short text, as in "0123456789" contains it?: all of the text at once.
    if size == 1 && (4..16).contains(&text.len()) {
        let wanted = fold(part[0])?;
        let end = text.len() - 4;
        // SAFETY: four units begin at each of these places.
        let four = |at: usize| unsafe { text.as_ptr().add(at).cast::<u64>().read_unaligned() };
        let here = vector::of([four(0), four(end.min(4)), four(end.saturating_sub(4)), four(end)]);
        let letters = if (0x61..=0x7A).contains(&wanted) { vector::or(here, vector::splat(0x20)) } else { here };
        let found = vector::mask(vector::equal(letters, vector::splat(wanted))) != 0;
        return (found || vector::all(vector::known(here))).then_some(found);
    }
    let mut lower = [0u16; LONGEST];
    for (to, &from) in lower.iter_mut().zip(part) {
        *to = fold(from)?;
    }
    let lower = &lower[..size];
    let matches = |at: usize| text[at..at + size].iter().zip(lower).all(|(&a, &b)| fold(a) == Some(b));

    const WIDTH: usize = 16;
    // At so many places the part could begin.
    let places = text.len() - size + 1;
    if places < WIDTH {
        // A character that is not known here may only be passed over when the answer is yes.
        let found = (0..places).any(matches);
        return (found || text.iter().all(|&u| fold(u).is_some())).then_some(found);
    }
    // Setting one bit makes small letters of capital ones, and other characters of some, which `matches` sorts out.
    let bit = vector::splat(0x20);
    let [first, last] = [vector::splat(lower[0] | 0x20), vector::splat(lower[size - 1] | 0x20)];
    // SAFETY: called with places where 16 units follow.
    let load = |at: usize| vector::load(unsafe { &*text.as_ptr().add(at).cast() });
    let mut seen = vector::splat(0);
    let mut at = 0;
    loop {
        // The last step goes back to end where the places end.
        at = at.min(places - WIDTH);
        let here = load(at);
        seen = vector::or(seen, here);
        let begins = vector::equal(vector::or(here, bit), first);
        let ends = vector::equal(vector::or(load(at + size - 1), bit), last);
        let mut hits = vector::mask(vector::and(begins, ends));
        while hits != 0 {
            if matches(at + hits.trailing_zeros() as usize / vector::BITS) {
                return Some(true);
            }
            hits &= hits - 1;
        }
        at += WIDTH;
        if at >= places {
            break;
        }
    }
    // Mostly the text is ASCII, which has none of these bits.
    let ascii = vector::all(vector::equal(vector::and(seen, vector::splat(0xFF80)), vector::splat(0)));
    let known = ascii || (0..places.div_ceil(WIDTH)).all(|i| vector::all(vector::known(load((i * WIDTH).min(places - WIDTH)))));
    let known = known && text[places..].iter().all(|&u| fold(u).is_some());
    known.then_some(false)
}

/// Never called: `usable` says no.
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
unsafe fn search(_: &[u16], _: &[u16]) -> Option<bool> { None }

#[cfg(all(test, any(target_arch = "x86_64", target_arch = "aarch64")))]
mod tests {
    use super::*;

    #[test]
    fn folds_as_unicode_does() {
        for unit in 0..=u16::MAX {
            if let (Some(lower), Some(c)) = (fold(unit), char::from_u32(unit as u32)) {
                assert!(c.to_lowercase().eq(char::from_u32(lower as u32)), "{unit:#x}");
            }
        }
    }

    #[test]
    fn searches_as_a_plain_loop_does() {
        if !usable() {
            return;
        }
        let mut state = 7u64;
        let mut random = |n: usize| {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (state >> 33) as usize % n
        };
        let letters: Vec<u16> = "aAbB@[`{zZ漢\u{2E80}\u{A63F}\u{A640}\u{2E7F}é".encode_utf16().collect();
        let (mut yes, mut no, mut unknown) = (0, 0, 0);
        for round in 0..400_000 {
            let kinds = if round % 2 == 0 { 2 } else { letters.len() - random(4) };
            let mut text = |n: usize| (0..n).map(|_| letters[random(kinds)]).collect::<Vec<_>>();
            let (a, b) = (text(round % 70), text(1 + round % 11));
            // SAFETY: the vectors are there.
            let found = unsafe { search(&a, &b) };
            let folded = |v: &[u16]| v.iter().map(|&u| fold(u).unwrap_or(u)).collect::<Vec<_>>();
            let (x, y) = (folded(&a), folded(&b));
            let expected = x.windows(y.len()).any(|w| w == y);
            match found {
                Some(found) => assert_eq!(found, expected, "{a:?} {b:?}"),
                None => assert!(b.len() > a.len() || [&a, &b].iter().any(|v| v.iter().any(|&u| fold(u).is_none()))),
            }
            match found {
                Some(true) => yes += 1,
                Some(false) => no += 1,
                None => unknown += 1,
            }
        }
        assert!(yes > 10_000 && no > 10_000 && unknown > 10_000, "{yes} {no} {unknown}");
    }
}
