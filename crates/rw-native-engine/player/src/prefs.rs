//! What the user picks in the options: it goes before the project's own settings and is kept for the next start.

use crate::session::TwConfig;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Options that are on or off. They stand for more than Scratch allows, so all are off unless a project asks for them.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Switch {
    SharpPen,
    Turbo,
    EndlessClones,
    OffStage,
    NoMiscLimits,
    EndlessLists,
}

pub const SWITCHES: [Switch; 6] = [
    Switch::SharpPen,
    Switch::Turbo,
    Switch::EndlessClones,
    Switch::OffStage,
    Switch::NoMiscLimits,
    Switch::EndlessLists,
];
/// The frame rates to pick from; `None` is the project's.
pub const RATES: [Option<f64>; 5] = [None, Some(30.0), Some(60.0), Some(120.0), Some(MAX_RATE)];
/// The engine runs no faster, like TurboWarp.
pub const MAX_RATE: f64 = 250.0;
pub const VOLUMES: [f64; 4] = [0.25, 0.5, 0.75, 1.0];
/// From here on a number of clones counts as no limit.
const ENDLESS: f64 = 1e6;

/// The frame rate somebody typed. `None` if it is not a number.
pub fn typed_rate(text: &str) -> Option<f64> {
    let rate = text
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|rate| rate.is_finite())?;
    Some(rate.clamp(1.0, MAX_RATE))
}

/// `None`: as the project wants it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Prefs {
    pub fps: Option<f64>,
    pub sharp_pen: Option<bool>,
    pub turbo: Option<bool>,
    pub endless_clones: Option<bool>,
    pub off_stage: Option<bool>,
    pub no_misc_limits: Option<bool>,
    pub endless_lists: Option<bool>,
    pub volume: f64,
}

impl Default for Prefs {
    fn default() -> Self {
        Prefs {
            fps: None,
            sharp_pen: None,
            turbo: None,
            endless_clones: None,
            off_stage: None,
            no_misc_limits: None,
            endless_lists: None,
            volume: 1.0,
        }
    }
}

impl Prefs {
    fn slot(&mut self, switch: Switch) -> &mut Option<bool> {
        match switch {
            Switch::SharpPen => &mut self.sharp_pen,
            Switch::Turbo => &mut self.turbo,
            Switch::EndlessClones => &mut self.endless_clones,
            Switch::OffStage => &mut self.off_stage,
            Switch::NoMiscLimits => &mut self.no_misc_limits,
            Switch::EndlessLists => &mut self.endless_lists,
        }
    }

    /// What the project says about it.
    fn own(own: &TwConfig, switch: Switch) -> bool {
        match switch {
            Switch::SharpPen => own.hq,
            Switch::Turbo => own.turbo,
            Switch::EndlessClones => own.max_clones >= ENDLESS,
            Switch::OffStage => !own.fencing,
            Switch::NoMiscLimits => !own.misc_limits,
            Switch::EndlessLists => false,
        }
    }

    pub fn is_on(&self, own: &TwConfig, switch: Switch) -> bool {
        self.clone().slot(switch).unwrap_or(Prefs::own(own, switch))
    }

    pub fn toggle(&mut self, own: &TwConfig, switch: Switch) {
        let next = !self.is_on(own, switch);
        *self.slot(switch) = (next != Prefs::own(own, switch)).then_some(next);
    }

    pub fn framerate(&self, own: &TwConfig) -> f64 {
        self.fps.unwrap_or(own.framerate)
    }

    pub fn max_clones(&self, own: &TwConfig) -> u32 {
        if self.is_on(own, Switch::EndlessClones) {
            u32::MAX
        } else if own.max_clones >= ENDLESS {
            300
        } else {
            own.max_clones.max(0.0) as u32
        }
    }

    pub fn load() -> Prefs {
        let read = || serde_json::from_slice(&std::fs::read(file()?).ok()?).ok();
        read().unwrap_or_default()
    }

    /// Switching off what one project asks for is not meant for all the others.
    pub fn save(&self) {
        let mut kept = self.clone();
        for switch in SWITCHES {
            let slot = kept.slot(switch);
            *slot = slot.filter(|on| *on);
        }
        let write = || {
            let path = file()?;
            std::fs::create_dir_all(path.parent()?).ok()?;
            std::fs::write(path, serde_json::to_vec_pretty(&kept).ok()?).ok()
        };
        if write().is_none() {
            eprintln!("the options could not be saved");
        }
    }
}

fn file() -> Option<PathBuf> {
    let folder = |name: &str| {
        std::env::var_os(name)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    let base = if cfg!(windows) {
        folder("APPDATA")
    } else if cfg!(target_os = "macos") {
        folder("HOME").map(|home| home.join("Library/Application Support"))
    } else {
        folder("XDG_CONFIG_HOME").or_else(|| folder("HOME").map(|home| home.join(".config")))
    };
    Some(base?.join("FastWarp Native Player").join("options.json"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_users_choice_goes_before_the_projects() {
        let plain = TwConfig::default();
        let mut prefs = Prefs::default();
        for switch in SWITCHES {
            assert!(
                !prefs.is_on(&plain, switch),
                "{switch:?} is not what Scratch does"
            );
        }
        assert_eq!(
            (prefs.framerate(&plain), prefs.max_clones(&plain)),
            (30.0, 300)
        );
        prefs.fps = Some(60.0);
        prefs.toggle(&plain, Switch::EndlessClones);
        assert_eq!(
            (prefs.framerate(&plain), prefs.max_clones(&plain)),
            (60.0, u32::MAX)
        );

        let own = TwConfig {
            hq: true,
            max_clones: 1e9,
            ..TwConfig::default()
        };
        let mut prefs = Prefs::default();
        assert!(prefs.is_on(&own, Switch::SharpPen));
        prefs.toggle(&own, Switch::EndlessClones);
        assert_eq!(prefs.max_clones(&own), 300);
        prefs.toggle(&own, Switch::EndlessClones);
        assert_eq!(prefs, Prefs::default());
    }

    #[test]
    fn a_typed_rate_stays_in_range() {
        for (text, rate) in [
            ("144", Some(144.0)),
            (" 23.5 ", Some(23.5)),
            ("0", Some(1.0)),
            ("999", Some(250.0)),
            ("", None),
            (".", None),
        ] {
            assert_eq!(typed_rate(text), rate, "{text:?}");
        }
        assert_eq!(crate::session::effective_framerate(MAX_RATE), MAX_RATE);
        assert_eq!(
            crate::session::effective_framerate(MAX_RATE + 1.0),
            MAX_RATE
        );
    }

    #[test]
    fn options_of_another_version_are_read() {
        let read: Prefs =
            serde_json::from_str(r#"{"fps":60.0,"sharp_pen":true,"unknown":1}"#).unwrap();
        assert_eq!(
            (read.fps, read.sharp_pen, read.volume),
            (Some(60.0), Some(true), 1.0)
        );
    }
}
