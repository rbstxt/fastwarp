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
}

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
        let rate = crate::jsmath::pow(2.0, (pitch / 10.0) / 12.0).max(1e-9);
        self.players.push(Player { id: self.next, target, key, waiting, end: now + seconds * 1000.0 / rate });
        self.next
    }
    pub fn finished(&self, id: u32, now: f64) -> bool { self.players.iter().find(|p| p.id == id).is_none_or(|p| now >= p.end) }
    pub fn stop_target(&mut self, target: crate::host::TargetId) { self.players.retain(|p| p.target != target || !p.waiting) }
    pub fn stop_all(&mut self) { self.players.clear() }
}
