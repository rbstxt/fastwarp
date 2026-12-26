//! When sounds end (`engine/web/host/audio.js`). Without a `Speaker`, nothing is heard and only the clock
//! decides when "play sound until done" ends; with one, sound events are forwarded as they happen.

/// Receives sound events from the engine when something is there to be heard.
/// Scripts keep their own clock for "play until done", using [`Speaker::duration`] when known.
pub trait Speaker: Send {
    /// Starts a sound. Playing the same `(sprite, sound)` replaces what was playing before; clones share `sprite`.
    fn play(&mut self, player: u32, target: u32, sprite: u32, sound: u32, pitch: f64, pan: f64, volume: f64);
    /// Updates pitch, pan and volume of all sounds playing for `target`.
    fn effects(&mut self, target: u32, pitch: f64, pan: f64, volume: f64);
    /// Stops one playing sound.
    fn stop(&mut self, player: u32);
    /// Stops all sounds belonging to `target`.
    fn stop_target(&mut self, target: u32);
    fn stop_all(&mut self);
    /// Plays a Music extension drum hit (1-indexed Scratch drum, or MIDI drum code when `midi` is true).
    fn drum(&mut self, _drum: i32, _midi: bool, _volume: f64) {}
    /// Plays a Music extension note (0-indexed instrument `0..21`, MIDI note `0..=130`, duration in seconds).
    fn note(&mut self, _instrument: u8, _note: f64, _seconds: f64, _volume: f64) {}
    /// Tells the speaker that a target selected instrument `0..21` so its samples can be prepared.
    fn instrument(&mut self, _instrument: u8) {}
    /// True decoded length of `(sprite, sound)` in seconds, once known.
    fn duration(&self, _sprite: u32, _sound: u32) -> Option<f64> { None }
}

pub struct Player {
    pub id: u32,
    pub target: crate::host::TargetId,
    /// Sprite and sound: a sound that is started again takes the place of the one before.
    key: (u32, u32),
    /// Told by "until done": stopping the sprite's scripts then stops the sound too.
    pub waiting: bool,
    started: f64,
    end: f64,
    rate: f64,
    /// Whether `end` already reflects the decoded file length instead of project.json metadata.
    decoded_len: bool,
}

/// How much faster a sound goes with this pitch effect.
fn rate(pitch: f64) -> f64 { crate::jsmath::pow(2.0, (pitch / 10.0) / 12.0).max(1e-9) }

/// Number passed to [`Speaker`] for a target so a reused slab slot after clone deletion does not collide.
#[inline]
fn speaker_target(target: crate::host::TargetId) -> u32 { target.number() as u32 }

#[derive(Default)]
pub struct Audio {
    players: Vec<Player>,
    next: u32,
    speaker: Option<Box<dyn Speaker>>,
}

impl Audio {
    pub fn set_speaker(&mut self, speaker: Option<Box<dyn Speaker>>) { self.speaker = speaker; }
    pub fn speaker_mut(&mut self) -> Option<&mut (dyn Speaker + 'static)> { self.speaker.as_deref_mut() }
    pub fn has_speaker(&self) -> bool { self.speaker.is_some() }

    /// Starts a sound that lasts `seconds` at its own pitch; `pitch`, `pan`, and `volume` are the target's state.
    #[allow(clippy::too_many_arguments)]
    pub fn play(&mut self, target: crate::host::TargetId, key: (u32, u32), seconds: f64, pitch: f64, pan: f64, volume: f64, waiting: bool, now: f64) -> u32 {
        let mut decoded_len = false;
        let seconds = match self.speaker.as_ref().and_then(|s| s.duration(key.0, key.1)) {
            Some(len) if len.is_finite() && len >= 0.0 => {
                decoded_len = true;
                len
            }
            _ => seconds,
        };
        if let Some(speaker) = &mut self.speaker {
            for p in &self.players {
                if p.key == key && p.end > now {
                    speaker.stop(p.id);
                }
            }
        }
        self.players.retain(|p| p.key != key && p.end > now);
        self.next += 1;
        let rate = rate(pitch);
        self.players.push(Player { id: self.next, target, key, waiting, started: now, end: now + seconds * 1000.0 / rate, rate, decoded_len });
        if let Some(speaker) = &mut self.speaker {
            speaker.play(self.next, speaker_target(target), key.0, key.1, pitch, pan, volume);
        }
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

    /// Forwards updated effects and volume to the speaker, if one is attached.
    pub fn set_effects(&mut self, target: crate::host::TargetId, pitch: f64, pan: f64, volume: f64) {
        if let Some(speaker) = &mut self.speaker {
            speaker.effects(speaker_target(target), pitch, pan, volume);
        }
    }

    pub fn finished(&mut self, id: u32, now: f64) -> bool {
        let Some(p) = self.players.iter_mut().find(|p| p.id == id) else { return true };
        if !p.decoded_len
            && let Some(len) = self.speaker.as_ref().and_then(|s| s.duration(p.key.0, p.key.1))
            && len.is_finite()
            && len >= 0.0
        {
            p.decoded_len = true;
            let elapsed_ms = (now - p.started).max(0.0);
            p.end = p.started + elapsed_ms.min(len * 1000.0 / p.rate) + (len * 1000.0 / p.rate - elapsed_ms).max(0.0);
        }
        now >= p.end
    }

    pub fn stop_target(&mut self, target: crate::host::TargetId) {
        if let Some(speaker) = &mut self.speaker {
            for p in &self.players {
                if p.target == target && p.waiting {
                    speaker.stop(p.id);
                }
            }
        }
        self.players.retain(|p| p.target != target || !p.waiting);
    }

    pub fn stop_all(&mut self) {
        self.players.clear();
        if let Some(speaker) = &mut self.speaker {
            speaker.stop_all();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Debug, PartialEq)]
    enum Event {
        Play { player: u32, target: u32, sprite: u32, sound: u32, pitch: f64, pan: f64, volume: f64 },
        Effects { target: u32, pitch: f64, pan: f64, volume: f64 },
        Stop(u32),
        StopAll,
    }

    #[derive(Default)]
    struct Log {
        events: Arc<Mutex<Vec<Event>>>,
        durations: Arc<Mutex<Vec<((u32, u32), f64)>>>,
    }

    struct MockSpeaker {
        events: Arc<Mutex<Vec<Event>>>,
        durations: Arc<Mutex<Vec<((u32, u32), f64)>>>,
    }

    impl Speaker for MockSpeaker {
        fn play(&mut self, player: u32, target: u32, sprite: u32, sound: u32, pitch: f64, pan: f64, volume: f64) {
            self.events.lock().unwrap().push(Event::Play { player, target, sprite, sound, pitch, pan, volume });
        }
        fn effects(&mut self, target: u32, pitch: f64, pan: f64, volume: f64) {
            self.events.lock().unwrap().push(Event::Effects { target, pitch, pan, volume });
        }
        fn stop(&mut self, player: u32) {
            self.events.lock().unwrap().push(Event::Stop(player));
        }
        fn stop_target(&mut self, _target: u32) {}
        fn stop_all(&mut self) {
            self.events.lock().unwrap().push(Event::StopAll);
        }
        fn duration(&self, sprite: u32, sound: u32) -> Option<f64> {
            self.durations.lock().unwrap().iter().find(|(k, _)| *k == (sprite, sound)).map(|(_, d)| *d)
        }
    }

    #[test]
    fn a_sound_ends_when_it_should() {
        let (one, two) = (crate::host::TargetId::from_number(1), crate::host::TargetId::from_number(2));
        let mut audio = Audio::default();
        let first = audio.play(one, (0, 0), 1.0, 0.0, 0.0, 100.0, true, 0.0);
        assert!(!audio.finished(first, 999.0) && audio.finished(first, 1000.0));
        // An octave up from the middle on: the other half second takes a quarter.
        audio.set_pitch(one, 120.0, 500.0);
        audio.set_pitch(two, -120.0, 500.0);
        assert!(!audio.finished(first, 749.0) && audio.finished(first, 750.0));
        // Played again, by a clone too, it stops where it was.
        let second = audio.play(two, (0, 0), 1.0, -120.0, 0.0, 100.0, false, 600.0);
        assert!(audio.finished(first, 600.0) && !audio.finished(second, 2599.0) && audio.finished(second, 2600.0));
        // Only sounds that a stopped script waited for stop with it.
        let third = audio.play(two, (0, 1), 1.0, 0.0, 0.0, 100.0, true, 600.0);
        audio.stop_target(two);
        assert!(audio.finished(third, 600.0) && !audio.finished(second, 600.0));
        audio.stop_all();
        assert!(audio.finished(second, 600.0));
    }

    #[test]
    fn speaker_receives_events_and_decoded_duration() {
        let log = Log::default();
        let mut audio = Audio::default();
        audio.set_speaker(Some(Box::new(MockSpeaker { events: log.events.clone(), durations: log.durations.clone() })));
        let (one, two) = (crate::host::TargetId::from_number(1), crate::host::TargetId::from_number(2));
        log.durations.lock().unwrap().push(((0, 0), 1.5));

        let first = audio.play(one, (0, 0), 1.0, 0.0, -50.0, 80.0, true, 0.0);
        assert!(!audio.finished(first, 1499.0) && audio.finished(first, 1500.0));
        // Clone replays the same (sprite, sound): speaker gets stop(first) before play(second).
        let second = audio.play(two, (0, 0), 1.0, 120.0, 50.0, 60.0, false, 100.0);
        audio.set_effects(two, 60.0, 25.0, 40.0);
        audio.stop_target(two); // `second` is not waiting, so it keeps playing.
        let third = audio.play(two, (0, 1), 1.0, 0.0, 0.0, 100.0, true, 200.0);
        audio.stop_target(two);
        audio.stop_all();

        let events = log.events.lock().unwrap().clone();
        assert_eq!(
            events,
            vec![
                Event::Play { player: first, target: 1, sprite: 0, sound: 0, pitch: 0.0, pan: -50.0, volume: 80.0 },
                Event::Stop(first),
                Event::Play { player: second, target: 2, sprite: 0, sound: 0, pitch: 120.0, pan: 50.0, volume: 60.0 },
                Event::Effects { target: 2, pitch: 60.0, pan: 25.0, volume: 40.0 },
                Event::Play { player: third, target: 2, sprite: 0, sound: 1, pitch: 0.0, pan: 0.0, volume: 100.0 },
                Event::Stop(third),
                Event::StopAll,
            ]
        );
    }
}
