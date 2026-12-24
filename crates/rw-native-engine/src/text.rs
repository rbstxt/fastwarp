//! Text functions of the runtime again, with the processor's vector instructions.
//!
//! WebAssembly has vectors of 16 bytes and no way to jump on one of them quickly; a search through a long text
//! is several times faster with AVX2. What stands here answers the usual cases and leaves the others to the
//! runtime's own function, so it need not know all of JavaScript's rules for upper and lower case.
//!
//! Compiled code calls these directly (direct.rs). They read the runtime's memory, which never moves
//! (`memory_may_move` in engine.rs).

use crate::direct::{Context, FuncRef};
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
    #[cfg(target_arch = "x86_64")]
    if let Some(func) = contains_func.filter(|f| f.typed::<(i64, i64), i32>(&*store).is_ok() && std::is_x86_feature_detected!("avx2")) {
        let mut records = std::mem::take(&mut store.data_mut().leaves);
        let memory = memory.data_ptr(&*store).cast_const();
        // SAFETY: the type was checked. `contains` stays in registers, and neither traps nor panics. The original
        // may trap, which leaves this frame without returning; it holds nothing that has to be dropped.
        let func = unsafe { records.replace(&mut *store, func, contains as extern "sysv64" fn(_, _, _, _) -> _ as *const (), |original| Over { memory, original }) };
        store.data_mut().leaves = records;
        linker.define(&mut *store, "rt", "rt_contains", func)?;
    }
    #[cfg(not(target_arch = "x86_64"))]
    let _ = (linker, store, memory, contains_func);
    Ok(())
}

/// The text of a string value.
///
/// # Safety
/// `bits` is a value that the runtime made, and `memory` its memory.
#[cfg(target_arch = "x86_64")]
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

/// `rt_contains(text, part)`: whether the text contains the part, upper and lower case being the same.
#[cfg(target_arch = "x86_64")]
extern "sysv64" fn contains(over: *const Over, caller: Context, text: i64, part: i64) -> i32 {
    // SAFETY: the context is the one made in `define`, for a processor with AVX2; the values come from
    // compiled code. The original has the same type and gets what it would have got.
    unsafe {
        let over = &*over;
        if let (Some(text), Some(part)) = (units(over.memory, text), units(over.memory, part))
            && let Some(found) = search(text, part)
        {
            return found as i32;
        }
        let original: extern "sysv64" fn(Context, Context, i64, i64) -> i32 = std::mem::transmute(over.original.wasm_call);
        original(over.original.context, caller, text, part)
    }
}

/// Longer parts are left to the runtime.
#[cfg(target_arch = "x86_64")]
const LONGEST: usize = 256;

/// Lower case for a character whose lower case is known here to be one unit: ASCII, and from the CJK radicals
/// to the Vai syllables, among them kana and Chinese characters, where there is no case.
#[cfg(target_arch = "x86_64")]
#[inline(always)]
fn fold(unit: u16) -> Option<u16> {
    match unit {
        0x41..=0x5A => Some(unit | 0x20),
        ..0x80 | 0x2E80..=0xA63F => Some(unit),
        _ => None,
    }
}

/// `None` when a character is there whose lower case is not known here and might matter.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
fn search(text: &[u16], part: &[u16]) -> Option<bool> {
    use std::arch::x86_64::*;
    let size = part.len();
    if size == 0 || size > LONGEST || size > text.len() {
        return None;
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
    let [first, last] = [lower[0], lower[size - 1]].map(|u| _mm256_set1_epi16(u as i16));
    let fold_all = |x: __m256i| {
        let upper = _mm256_and_si256(_mm256_cmpgt_epi16(x, _mm256_set1_epi16(0x40)), _mm256_cmpgt_epi16(_mm256_set1_epi16(0x5B), x));
        _mm256_or_si256(x, _mm256_and_si256(upper, _mm256_set1_epi16(0x20)))
    };
    let known = |x: __m256i| {
        let ascii = _mm256_cmpeq_epi16(_mm256_srli_epi16::<7>(x), _mm256_setzero_si256());
        let over = _mm256_subs_epu16(_mm256_sub_epi16(x, _mm256_set1_epi16(0x2E80)), _mm256_set1_epi16((0xA63Fu16 - 0x2E80) as i16));
        _mm256_or_si256(ascii, _mm256_cmpeq_epi16(over, _mm256_setzero_si256()))
    };
    // SAFETY: called with places where 16 units follow.
    let load = |at: usize| unsafe { _mm256_loadu_si256(text.as_ptr().add(at).cast()) };
    let mut all_known = _mm256_set1_epi16(-1);
    let mut at = 0;
    loop {
        // The last step goes back to end where the places end.
        at = at.min(places - WIDTH);
        let here = load(at);
        all_known = _mm256_and_si256(all_known, known(here));
        let begins = _mm256_cmpeq_epi16(fold_all(here), first);
        let ends = _mm256_cmpeq_epi16(fold_all(load(at + size - 1)), last);
        let mut hits = _mm256_movemask_epi8(_mm256_and_si256(begins, ends)) as u32 & 0x5555_5555;
        while hits != 0 {
            if matches(at + hits.trailing_zeros() as usize / 2) {
                return Some(true);
            }
            hits &= hits - 1;
        }
        at += WIDTH;
        if at >= places {
            break;
        }
    }
    let known = _mm256_movemask_epi8(all_known) == -1 && text[places..].iter().all(|&u| fold(u).is_some());
    known.then_some(false)
}

#[cfg(all(test, target_arch = "x86_64"))]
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
        if !std::is_x86_feature_detected!("avx2") {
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
            // SAFETY: AVX2 is there.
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
