// SPDX-License-Identifier: GPL-3.0-only
//! Desktop settings that TurboWarp keeps in `localStorage` (`tw:username`, `tw:cloud`,
//! `tw:restore-point-interval`). The native shell stores them in the OS application-data
//! directory next to its restore points.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

const SETTINGS_FILE: &str = "settings.json";

/// Application-data directory for the desktop app.
///
/// `eframe::storage_dir` already selects the OS-correct location (Linux XDG data home, macOS
/// `~/Library/Application Support`, Windows roaming AppData), so the shell does not need another
/// `directories` dependency. `RUSTWARP_APP_DATA_DIR` overrides it for portable installs and tests.
pub fn app_data_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("RUSTWARP_APP_DATA_DIR")
        && !dir.is_empty()
    {
        return Some(PathBuf::from(dir));
    }
    platform_app_data_dir()
}

#[cfg(target_os = "macos")]
fn platform_app_data_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|home| {
        PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("FastWarp")
    })
}

#[cfg(target_os = "windows")]
fn platform_app_data_dir() -> Option<PathBuf> {
    std::env::var_os("APPDATA").map(|appdata| PathBuf::from(appdata).join("FastWarp").join("data"))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn platform_app_data_dir() -> Option<PathBuf> {
    let data_home = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".local").join("share")))?;
    Some(data_home.join("rustwarp"))
}

#[cfg(not(any(unix, target_os = "windows")))]
fn platform_app_data_dir() -> Option<PathBuf> {
    None
}

/// Subdirectory that holds restore point metadata, archives and thumbnails.
pub fn restore_store_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("restore-points")
}

/// Persisted desktop preferences (the native equivalent of TurboWarp's `localStorage` keys).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct NativeSettings {
    /// `tw:username`. A random `player####` name is generated when absent.
    pub username: Option<String>,
    /// `tw:cloud`: whether cloud variables may connect (default `true`).
    pub cloud_enabled: Option<bool>,
    /// `tw:restore-point-interval` in milliseconds. Negative disables automatic restore points.
    /// Absent means TurboWarp's 5 minute default.
    pub restore_interval_ms: Option<i64>,
    /// Custom cloud server URL (`?cloud_host=` in the web build). Absent means the TurboWarp
    /// cloud data server is used for projects loaded by id.
    pub cloud_host: Option<String>,
}

impl NativeSettings {
    /// Read settings from `dir/settings.json`. Missing or unreadable files yield defaults.
    pub fn load(dir: Option<&Path>) -> Self {
        let Some(dir) = dir else {
            return Self::default();
        };
        let path = dir.join(SETTINGS_FILE);
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Self::default(),
            Err(err) => {
                log::warn!(
                    "[native-settings] could not read {}: {err}",
                    path.display()
                );
                return Self::default();
            }
        };
        match serde_json::from_slice(&bytes) {
            Ok(settings) => settings,
            Err(err) => {
                log::warn!(
                    "[native-settings] ignoring invalid settings in {}: {err}",
                    path.display()
                );
                Self::default()
            }
        }
    }

    /// Persist settings to `dir/settings.json`. Failures are logged, never fatal.
    pub fn save(&self, dir: Option<&Path>) {
        let Some(dir) = dir else {
            return;
        };
        if let Err(err) = std::fs::create_dir_all(dir) {
            log::warn!(
                "[native-settings] could not create {}: {err}",
                dir.display()
            );
            return;
        }
        let path = dir.join(SETTINGS_FILE);
        let tmp = dir.join(format!("{SETTINGS_FILE}.tmp"));
        let json = match serde_json::to_vec_pretty(self) {
            Ok(json) => json,
            Err(err) => {
                log::warn!("[native-settings] could not serialize settings: {err}");
                return;
            }
        };
        if let Err(err) = std::fs::write(&tmp, json).and_then(|()| std::fs::rename(&tmp, &path)) {
            let _ = std::fs::remove_file(&tmp);
            log::warn!("[native-settings] could not write {}: {err}", path.display());
        }
    }

    pub fn username(&self) -> Option<&str> {
        self.username.as_deref()
    }

    pub fn cloud_enabled(&self) -> bool {
        self.cloud_enabled.unwrap_or(true)
    }

    /// Restore interval in milliseconds, clamped like `tw-restore-point-api.js:700-731`.
    pub fn restore_interval_ms(&self, default_ms: u64) -> u64 {
        match self.restore_interval_ms {
            Some(ms) if ms < 0 => 0,
            Some(ms) => ms as u64,
            None => default_ms,
        }
    }

    /// Store an interval using TurboWarp's convention (negative = disabled).
    pub fn set_restore_interval_ms(&mut self, interval_ms: u64) {
        self.restore_interval_ms = if interval_ms == 0 {
            Some(-1)
        } else {
            Some(interval_ms.min(i64::MAX as u64) as i64)
        };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "rustwarp_settings_{label}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    #[test]
    fn settings_round_trip_and_defaults() {
        let dir = temp_dir("round_trip");
        let mut settings = NativeSettings {
            username: Some("player1234".into()),
            cloud_enabled: Some(false),
            restore_interval_ms: None,
            cloud_host: Some("wss://example.test/cloud".into()),
        };
        settings.set_restore_interval_ms(60_000);
        settings.save(Some(&dir));

        let loaded = NativeSettings::load(Some(&dir));
        assert_eq!(loaded, settings);
        assert_eq!(loaded.username(), Some("player1234"));
        assert!(!loaded.cloud_enabled());
        assert_eq!(loaded.restore_interval_ms(300_000), 60_000);

        settings.set_restore_interval_ms(0);
        assert_eq!(settings.restore_interval_ms, Some(-1));
        assert_eq!(settings.restore_interval_ms(300_000), 0);
        assert_eq!(NativeSettings::default().restore_interval_ms(300_000), 300_000);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn invalid_settings_fall_back_to_defaults() {
        let dir = temp_dir("invalid");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(SETTINGS_FILE), b"{broken").unwrap();
        assert_eq!(NativeSettings::load(Some(&dir)), NativeSettings::default());
        let _ = std::fs::remove_dir_all(dir);
    }
}
