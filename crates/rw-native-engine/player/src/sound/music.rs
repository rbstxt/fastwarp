//! Music extension sample pack (`engine/web/host/music.pack`, from TurboWarp/scratch-vm, MPL-2.0).
//!
//! Embeds the 1.5 MB pack of 18 drums and 21 melodic instruments and decodes individual samples on
//! demand into 16-bit PCM.

use super::decode::{Pcm, decode_whole};
use std::sync::Arc;

/// Packed samples: 4-byte LE JSON length, JSON table, then raw MP3 files.
const PACK: &[u8] = include_bytes!("../../../../../engine/web/host/music.pack");

pub const MOST_MUSIC_VOICES: usize = 30;

#[derive(Debug)]
struct Instrument {
    release: f64,
    notes: Vec<f64>,
    /// Index into `Pack::samples`.
    samples: Vec<usize>,
}

/// Parsed index into `music.pack`.
pub struct Pack {
    table_end: usize,
    /// `(offset_from_table_end, length)` for every MP3 in the pack.
    ranges: Vec<(usize, usize)>,
    /// Drum sample indices (`0..18`).
    drums: Vec<usize>,
    instruments: Vec<Instrument>,
    midi_drums: Vec<usize>,
}

/// A resolved drum or note ready to decode/play.
#[derive(Clone, Copy, Debug)]
pub struct Pick {
    /// Index into `Pack::ranges`.
    pub sample: usize,
    /// Playback speed multiplier relative to the sample's recorded pitch.
    pub rate: f64,
    /// Note duration in seconds (`f64::INFINITY` for drums).
    pub duration: f64,
    /// Release fade-out in seconds after `duration`.
    pub release: f64,
}

impl Pack {
    pub fn load() -> Option<Self> {
        if PACK.len() < 4 {
            return None;
        }
        let len = u32::from_le_bytes([PACK[0], PACK[1], PACK[2], PACK[3]]) as usize;
        let table_end = 4usize.checked_add(len)?;
        let json = std::str::from_utf8(PACK.get(4..table_end)?).ok()?;
        let mut p = Json::new(json);
        let mut ranges = Vec::new();
        let mut drums = Vec::new();
        let mut instruments = Vec::new();
        let mut midi_drums = Vec::new();

        p.expect('{')?;
        let mut first = true;
        while !p.eat('}') {
            if !first {
                p.expect(',')?;
            }
            first = false;
            let key = p.string()?;
            p.expect(':')?;
            match key {
                "drums" => {
                    drums = p.array(|p| {
                        let range = p.pair()?;
                        let id = ranges.len();
                        ranges.push(range);
                        Some(id)
                    })?;
                }
                "instruments" => {
                    instruments = p.array(|p| {
                        p.expect('{')?;
                        let (mut release, mut notes, mut samples) = (0.01, Vec::new(), Vec::new());
                        let mut first_f = true;
                        while !p.eat('}') {
                            if !first_f {
                                p.expect(',')?;
                            }
                            first_f = false;
                            let f = p.string()?;
                            p.expect(':')?;
                            match f {
                                "release" => release = p.number()?,
                                "notes" => notes = p.array(|p| p.number())?,
                                "files" => {
                                    samples = p.array(|p| {
                                        let range = p.pair()?;
                                        let id = ranges.len();
                                        ranges.push(range);
                                        Some(id)
                                    })?;
                                }
                                _ => p.skip_value()?,
                            }
                        }
                        if notes.len() != samples.len() || notes.is_empty() {
                            return None;
                        }
                        Some(Instrument {
                            release,
                            notes,
                            samples,
                        })
                    })?;
                }
                "midiDrums" => {
                    midi_drums = p.array(|p| Some(p.number()? as usize))?;
                }
                _ => p.skip_value()?,
            }
        }
        (!drums.is_empty() && !instruments.is_empty()).then_some(Self {
            table_end,
            ranges,
            drums,
            instruments,
            midi_drums,
        })
    }

    pub fn sample_count(&self) -> usize {
        self.ranges.len()
    }

    pub fn decode_sample(&self, id: usize) -> Option<Arc<Pcm>> {
        let &(off, len) = self.ranges.get(id)?;
        let start = self.table_end.checked_add(off)?;
        let bytes = PACK.get(start..start.checked_add(len)?)?;
        decode_whole(bytes, Some("mp3")).ok().map(Arc::new)
    }

    /// Sample indices used by a 0-indexed Scratch instrument (`0..21`).
    pub fn instrument_samples(&self, instrument: u8) -> &[usize] {
        let idx = (instrument as usize) % self.instruments.len();
        &self.instruments[idx].samples
    }

    /// Resolves a drum (`drum` is 1-indexed when `!midi`, or MIDI note code when `midi`).
    pub fn pick_drum(&self, drum: i32, midi: bool) -> Option<Pick> {
        let idx = if midi {
            drum.checked_sub(35)
                .and_then(|i| usize::try_from(i).ok())
                .and_then(|i| self.midi_drums.get(i).copied())
                .unwrap_or(2)
        } else {
            drum.wrapping_sub(1).rem_euclid(self.drums.len() as i32) as usize
        };
        let &sample = self.drums.get(idx % self.drums.len())?;
        Some(Pick {
            sample,
            rate: 1.0,
            duration: f64::INFINITY,
            release: 0.0,
        })
    }

    /// Resolves a note for a 0-indexed instrument (`0..21`) and MIDI note (`0..=130`).
    pub fn pick_note(&self, instrument: u8, note: f64) -> Option<Pick> {
        if !note.is_finite() {
            return None;
        }
        let inst = self
            .instruments
            .get((instrument as usize) % self.instruments.len())?;
        let mut i = inst.notes.len() - 1;
        while i > 0 && note < inst.notes[i] {
            i -= 1;
        }
        let sample = inst.samples[i];
        let rate = 2.0_f64.powf((note - inst.notes[i]) / 12.0);
        Some(Pick {
            sample,
            rate,
            duration: 0.0,
            release: inst.release.max(0.01),
        })
    }
}

/// Tiny JSON reader just sufficient for `music.pack`'s table.
struct Json<'a>(&'a [u8], usize);

impl<'a> Json<'a> {
    fn new(s: &'a str) -> Self {
        Self(s.as_bytes(), 0)
    }
    fn ws(&mut self) {
        while self.1 < self.0.len() && self.0[self.1].is_ascii_whitespace() {
            self.1 += 1;
        }
    }
    fn eat(&mut self, ch: char) -> bool {
        self.ws();
        if self.0.get(self.1) == Some(&(ch as u8)) {
            self.1 += 1;
            true
        } else {
            false
        }
    }
    fn expect(&mut self, ch: char) -> Option<()> {
        self.eat(ch).then_some(())
    }
    fn string(&mut self) -> Option<&'a str> {
        self.expect('"')?;
        let start = self.1;
        while self.1 < self.0.len() && self.0[self.1] != b'"' {
            if self.0[self.1] == b'\\' {
                self.1 += 1;
            }
            self.1 += 1;
        }
        let end = self.1;
        self.expect('"')?;
        std::str::from_utf8(self.0.get(start..end)?).ok()
    }
    fn number(&mut self) -> Option<f64> {
        self.ws();
        let start = self.1;
        while self.1 < self.0.len()
            && (self.0[self.1].is_ascii_digit()
                || matches!(self.0[self.1], b'-' | b'+' | b'.' | b'e' | b'E'))
        {
            self.1 += 1;
        }
        std::str::from_utf8(self.0.get(start..self.1)?)
            .ok()?
            .parse()
            .ok()
    }
    fn array<T>(&mut self, mut item: impl FnMut(&mut Self) -> Option<T>) -> Option<Vec<T>> {
        self.expect('[')?;
        let mut out = Vec::new();
        let mut first = true;
        while !self.eat(']') {
            if !first {
                self.expect(',')?;
            }
            first = false;
            out.push(item(self)?);
        }
        Some(out)
    }
    fn pair(&mut self) -> Option<(usize, usize)> {
        self.expect('[')?;
        let a = self.number()? as usize;
        self.expect(',')?;
        let b = self.number()? as usize;
        self.expect(']')?;
        Some((a, b))
    }
    fn skip_value(&mut self) -> Option<()> {
        self.ws();
        match self.0.get(self.1)? {
            b'"' => {
                self.string()?;
            }
            b'[' => {
                self.1 += 1;
                let mut first = true;
                while !self.eat(']') {
                    if !first {
                        self.expect(',')?;
                    }
                    first = false;
                    self.skip_value()?;
                }
            }
            b'{' => {
                self.1 += 1;
                let mut first = true;
                while !self.eat('}') {
                    if !first {
                        self.expect(',')?;
                    }
                    first = false;
                    self.string()?;
                    self.expect(':')?;
                    self.skip_value()?;
                }
            }
            _ => {
                self.number()?;
            }
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pack_parses_and_decodes_drum_and_piano() {
        let pack = Pack::load().expect("music.pack should parse");
        assert_eq!(pack.drums.len(), 18);
        assert_eq!(pack.instruments.len(), 21);
        assert_eq!(pack.midi_drums.len(), 47);

        let snare = pack.pick_drum(1, false).unwrap();
        let snare_pcm = pack.decode_sample(snare.sample).expect("snare mp3 decodes");
        assert!(snare_pcm.frame_count() > 1000);

        // MIDI note 60 on Piano (instrument 0) should hit the C4 sample at rate 1.0; note 72 at 2.0 or C5 at 1.0.
        let c4 = pack.pick_note(0, 60.0).unwrap();
        assert!((c4.rate - 1.0).abs() < 1e-12);
        let c4_pcm = pack.decode_sample(c4.sample).expect("piano C4 decodes");
        assert!(c4_pcm.frame_count() > 1000);
        let fs4 = pack.pick_note(0, 66.0).unwrap();
        assert!((fs4.rate - 2.0_f64.powf(0.5)).abs() < 1e-12);
        assert!(pack.pick_note(0, f64::NAN).is_none());

        // Out-of-range MIDI drum falls back to index 2 (Side Stick).
        assert_eq!(
            pack.pick_drum(1, true).unwrap().sample,
            pack.pick_drum(3, false).unwrap().sample
        );
    }
}
