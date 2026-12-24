//! When sounds end (`engine/web/host/audio.js` in its headless form). Nothing is heard here; what counts is
//! that "play sound until done" waits as long as it should.

pub struct Player {
    pub id: u32,
    pub target: crate::host::TargetId,
    /// Sprite and sound: a sound that is started again takes the place of the one before.
    key: (u32, u32),
    /// Told by "until done": stopping the sprite's scripts then stops the sound too.
    pub waiting: bool,
    end: f64,
    rate: f64,
}

/// How much faster a sound goes with this pitch effect.
fn rate(pitch: f64) -> f64 { crate::jsmath::pow(2.0, (pitch / 10.0) / 12.0).max(1e-9) }

#[derive(Default)]
pub struct Audio {
    players: Vec<Player>,
    next: u32,
}

impl Audio {
    /// Starts a sound that lasts `seconds` at its own pitch; `pitch` is the sprite's effect.
    pub fn play(&mut self, target: crate::host::TargetId, key: (u32, u32), seconds: f64, pitch: f64, waiting: bool, now: f64) -> u32 {
        self.players.retain(|p| p.key != key && p.end > now);
        self.next += 1;
        let rate = rate(pitch);
        self.players.push(Player { id: self.next, target, key, waiting, end: now + seconds * 1000.0 / rate, rate });
        self.next
    }
    /// The pitch effect of a sprite has changed: what is left of its sounds takes longer or shorter.
    pub fn set_pitch(&mut self, target: crate::host::TargetId, pitch: f64, now: f64) {
        let rate = rate(pitch);
        for p in self.players.iter_mut().filter(|p| p.target == target && p.end > now) {
            p.end = now + (p.end - now) * p.rate / rate;
            p.rate = rate;
        }
    }
    pub fn finished(&self, id: u32, now: f64) -> bool { self.players.iter().find(|p| p.id == id).is_none_or(|p| now >= p.end) }
    pub fn stop_target(&mut self, target: crate::host::TargetId) { self.players.retain(|p| p.target != target || !p.waiting) }
    pub fn stop_all(&mut self) { self.players.clear() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sound_ends_when_it_should() {
        let (one, two) = (crate::host::TargetId::from_number(1), crate::host::TargetId::from_number(2));
        let mut audio = Audio::default();
        let first = audio.play(one, (0, 0), 1.0, 0.0, true, 0.0);
        assert!(!audio.finished(first, 999.0) && audio.finished(first, 1000.0));
        // An octave up from the middle on: the other half second takes a quarter.
        audio.set_pitch(one, 120.0, 500.0);
        audio.set_pitch(two, -120.0, 500.0);
        assert!(!audio.finished(first, 749.0) && audio.finished(first, 750.0));
        // Played again, by a clone too, it stops where it was.
        let second = audio.play(two, (0, 0), 1.0, -120.0, false, 600.0);
        assert!(audio.finished(first, 600.0) && !audio.finished(second, 2599.0) && audio.finished(second, 2600.0));
        // Only sounds that a stopped script waited for stop with it.
        let third = audio.play(two, (0, 1), 1.0, 0.0, true, 600.0);
        audio.stop_target(two);
        assert!(audio.finished(third, 600.0) && !audio.finished(second, 600.0));
        audio.stop_all();
        assert!(audio.finished(second, 600.0));
    }
}
