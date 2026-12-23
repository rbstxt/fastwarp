use std::borrow::Cow;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};

use serde_json::Value;

type Labels = &'static [(&'static str, &'static str)];
type AddonMessages = &'static [((&'static str, &'static str), &'static str)];

include!(concat!(env!("OUT_DIR"), "/addon_locales.rs"));

struct Installed {
    lang: String,
    labels: Labels,
    addons: AddonMessages,
}

/// Every bundle installed so far. Keeping them all means switching between languages never
/// drops the active one, whatever order the downloads finish in.
static INSTALLED: Mutex<Vec<Installed>> = Mutex::new(Vec::new());
/// Bumped on every install so a `Locale` that was set before its bundle arrived refreshes.
static INSTALL_VERSION: AtomicU32 = AtomicU32::new(0);

fn installed_for(name: &str, base: &str) -> Option<(Labels, AddonMessages)> {
    let installed = INSTALLED.lock().ok()?;
    let find = |lang: &str| installed.iter().find(|entry| entry.lang == lang);
    find(name)
        .or_else(|| find(base))
        .map(|entry| (entry.labels, entry.addons))
}

/// Install one locale's addon labels and messages from a JSON bundle at runtime.
///
/// The bundle has the shape `{"labels": {key: text}, "addons": {"id/@key": text}}`
/// (emitted by webpack as `static/i18n/addons/<locale>.json`). The standalone addon
/// settings page fetches only the active locale instead of embedding all seventeen;
/// the strings are leaked once per installed locale so everything keeps borrowing
/// `&'static str`.
pub fn install_bundle(lang: &str, json: &str) -> bool {
    #[derive(serde::Deserialize)]
    struct Bundle {
        #[serde(default)]
        labels: std::collections::BTreeMap<String, String>,
        #[serde(default)]
        addons: std::collections::BTreeMap<String, String>,
    }
    let lang = lang.trim().to_ascii_lowercase();
    if lang.is_empty() {
        return false;
    }
    let Ok(bundle) = serde_json::from_str::<Bundle>(json) else {
        return false;
    };
    fn leak(text: String) -> &'static str {
        Box::leak(text.into_boxed_str())
    }
    let mut labels: Vec<(&'static str, &'static str)> = bundle
        .labels
        .into_iter()
        .map(|(key, value)| (leak(key), leak(value)))
        .collect();
    labels.sort_unstable_by_key(|&(key, _)| key);
    let mut addons: Vec<((&'static str, &'static str), &'static str)> = bundle
        .addons
        .into_iter()
        .filter_map(|(key, value)| {
            let key = leak(key);
            let (id, message) = key.split_once("/@")?;
            Some(((id, message), leak(value)))
        })
        .collect();
    addons.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    let labels: Labels = Box::leak(labels.into_boxed_slice());
    let addons: AddonMessages = Box::leak(addons.into_boxed_slice());
    let Ok(mut installed) = INSTALLED.lock() else {
        return false;
    };
    installed.retain(|entry| entry.lang != lang);
    installed.push(Installed {
        lang,
        labels,
        addons,
    });
    INSTALL_VERSION.fetch_add(1, Ordering::Relaxed);
    true
}

#[derive(Default)]
pub struct Locale {
    name: String,
    labels: Labels,
    addons: AddonMessages,
    install_version: u32,
}

impl Locale {
    /// Returns whether the locale, or the messages installed for it, changed.
    pub fn set(&mut self, locale: &str) -> bool {
        let install_version = INSTALL_VERSION.load(Ordering::Relaxed);
        if self.name.eq_ignore_ascii_case(locale) && self.install_version == install_version {
            return false;
        }
        self.install_version = install_version;
        self.name = locale.to_ascii_lowercase();
        let base = self.name.split('-').next().unwrap_or("en").to_owned();
        if let Some((labels, addons)) = installed_for(&self.name, &base) {
            self.labels = labels;
            self.addons = addons;
        } else {
            self.labels = select(LABELS, &self.name, &base).unwrap_or_default();
            self.addons = select(ADDONS, &self.name, &base).unwrap_or_default();
        }
        true
    }

    pub fn label<'a>(&self, key: &'a str) -> &'a str {
        find(self.labels, key)
            .or_else(|| find(ENGLISH, key))
            .unwrap_or(key)
    }

    pub fn addon<'a>(&self, id: &str, key: &str, original: &'a str) -> &'a str {
        self.addons
            .binary_search_by(|&(entry, _)| entry.cmp(&(id, key)))
            .ok()
            .map_or(original, |index| self.addons[index].1)
    }
}

fn select<T: Copy>(table: &[(&str, T)], name: &str, base: &str) -> Option<T> {
    find(table, name).or_else(|| find(table, base))
}

fn find<T: Copy>(table: &[(&str, T)], key: &str) -> Option<T> {
    table
        .binary_search_by(|&(entry, _)| entry.cmp(key))
        .ok()
        .map(|index| table[index].1)
}

pub fn display_value(value: &Value) -> Cow<'_, str> {
    match value {
        Value::String(value) => Cow::Borrowed(value),
        _ => Cow::Owned(value.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_bundle_installs_and_falls_back() {
        let json = r#"{
            "labels": {"search": "RUNTIME SEARCH", "extra": "RUNTIME EXTRA"},
            "addons": {
                "zzaddon/@name": "ZZ Name",
                "zzaddon/@description": "ZZ Desc"
            }
        }"#;
        assert!(install_bundle("zz-test", json));
        let mut locale = Locale::default();
        assert!(locale.set("zz-test"));
        assert_eq!(locale.label("search"), "RUNTIME SEARCH");
        // Missing labels fall back to the embedded English table, like a missing translation.
        assert_eq!(locale.label("reset"), "Reset");
        assert_eq!(locale.addon("zzaddon", "name", "Original"), "ZZ Name");
        assert_eq!(
            locale.addon("zzaddon", "description", "Original"),
            "ZZ Desc"
        );
        // Addons without a translation keep their manifest text.
        assert_eq!(locale.addon("other", "name", "Other"), "Other");

        // A base-language bundle ("zz") serves regional locales such as "zz-other".
        assert!(install_bundle(
            "zz",
            r#"{"labels":{"search":"ZZ BASE"},"addons":{}}"#
        ));
        assert!(locale.set("zz-other"));
        assert_eq!(locale.label("search"), "ZZ BASE");
        assert_eq!(locale.addon("zzaddon", "name", "Original"), "Original");
    }

    #[test]
    fn a_bundle_arriving_after_the_locale_was_set_is_picked_up() {
        let mut locale = Locale::default();
        assert!(locale.set("zy"));
        assert_eq!(locale.label("search"), "Search");
        assert!(install_bundle("zy", r#"{"labels":{"search":"LATE"}}"#));
        assert!(locale.set("zy"));
        assert_eq!(locale.label("search"), "LATE");
        // Another language finishing its download later must not drop this one.
        assert!(install_bundle("zx", r#"{"labels":{"search":"OTHER"}}"#));
        locale.set("zy");
        assert_eq!(locale.label("search"), "LATE");
    }

    #[test]
    fn malformed_bundle_is_rejected() {
        assert!(!install_bundle("zz-bad", "not json"));
        assert!(!install_bundle("", "{}"));
    }
}
