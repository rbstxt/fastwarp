//! Packager UI messages.
//!
//! The flattened locale tables in `../locales/` come from TurboWarp/packager 33ff9ff
//! (MPL-2.0), `src/locales/*.json` and `locale-names.json`.
//! Changes: flattened to `section.key` -> text maps, missing keys filled from English, and
//! the application name replaced with FastWarp. Only English is embedded.

use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{LazyLock, OnceLock};

const ENGLISH_JSON: &str = include_str!("../locales/en.json");
const LOCALE_NAMES_JSON: &str = include_str!("../locales/locale-names.json");

static ENGLISH: LazyLock<HashMap<String, String>> = LazyLock::new(|| parse_flat(ENGLISH_JSON));
static LOCALE_NAMES: LazyLock<BTreeMap<String, String>> =
    LazyLock::new(|| serde_json::from_str(LOCALE_NAMES_JSON).unwrap_or_default());

thread_local! {
    static LOADED: RefCell<HashMap<String, HashMap<String, String>>> = RefCell::new(HashMap::new());
    static REQUESTED: RefCell<HashSet<String>> = RefCell::new(HashSet::new());
    static REPAINT: RefCell<Option<egui::Context>> = RefCell::new(None);
}

static _ENGLISH_USED: OnceLock<()> = OnceLock::new();

fn parse_flat(json: &str) -> HashMap<String, String> {
    serde_json::from_str(json).unwrap_or_default()
}

/// Remember the egui context so a finished locale download can request a repaint.
pub fn set_repaint_ctx(ctx: egui::Context) {
    let _ = ENGLISH.len();
    let _ = _ENGLISH_USED.get_or_init(|| ());
    REPAINT.with(|slot| *slot.borrow_mut() = Some(ctx));
}

fn repaint() {
    crate::request_repaint();
    REPAINT.with(|slot| {
        if let Some(ctx) = slot.borrow().as_ref() {
            ctx.request_repaint();
        }
    });
}

/// Locale codes in the same order as upstream `locale-names.json`.
pub fn locale_codes() -> impl Iterator<Item = (&'static str, &'static str)> {
    LOCALE_NAMES
        .iter()
        .map(|(code, name)| (code.as_str(), name.as_str()))
}

pub fn is_known(locale: &str) -> bool {
    locale == "en" || LOCALE_NAMES.contains_key(locale)
}

pub fn locale_name(locale: &str) -> String {
    LOCALE_NAMES
        .get(locale)
        .cloned()
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| locale.to_owned())
}

pub fn install_locale(locale: &str, json: &str) -> bool {
    let Ok(map) = serde_json::from_str::<HashMap<String, String>>(json) else {
        return false;
    };
    if locale == "en" {
        return true;
    }
    LOADED.with(|loaded| {
        loaded.borrow_mut().insert(locale.to_owned(), map);
    });
    repaint();
    true
}

pub fn is_loaded(locale: &str) -> bool {
    locale == "en" || LOADED.with(|loaded| loaded.borrow().contains_key(locale))
}

/// Fetch and install a non-English locale once. Native builds only use installed bundles.
pub fn ensure_locale(locale: &str) {
    if locale == "en" || is_loaded(locale) {
        return;
    }
    let fresh = REQUESTED.with(|requested| requested.borrow_mut().insert(locale.to_owned()));
    if !fresh {
        return;
    }
    #[cfg(target_arch = "wasm32")]
    fetch_locale(locale.to_owned());
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = locale;
    }
}

#[cfg(target_arch = "wasm32")]
fn fetch_locale(locale: String) {
    use wasm_bindgen::JsCast as _;
    use wasm_bindgen_futures::JsFuture;

    wasm_bindgen_futures::spawn_local(async move {
        let Some(window) = web_sys::window() else {
            return;
        };
        let url = format!("/static/i18n/packager/{locale}.json");
        let Ok(value) = JsFuture::from(window.fetch_with_str(&url)).await else {
            return;
        };
        let Ok(response) = value.dyn_into::<web_sys::Response>() else {
            return;
        };
        if !response.ok() {
            return;
        }
        let Ok(promise) = response.text() else {
            return;
        };
        let Ok(text) = JsFuture::from(promise).await else {
            return;
        };
        if let Some(text) = text.as_string() {
            install_locale(&locale, &text);
        }
    });
}

/// Message lookup: current locale, then English, then the key itself.
pub fn t(locale: &str, key: &str) -> String {
    if locale != "en"
        && let Some(value) = LOADED.with(|loaded| {
            loaded
                .borrow()
                .get(locale)
                .and_then(|map| map.get(key))
                .cloned()
        })
    {
        return value;
    }
    ENGLISH.get(key).cloned().unwrap_or_else(|| key.to_owned())
}

pub fn tr(locale: &str, key: &str, pairs: &[(&str, &str)]) -> String {
    let mut text = t(locale, key);
    for (from, to) in pairs {
        text = text.replace(from, to);
    }
    text
}

/// Locale selected on the previous visit, else the first browser language upstream knows.
pub fn detect_initial_locale() -> String {
    #[cfg(target_arch = "wasm32")]
    {
        let window = web_sys::window();
        if let Some(window) = window.as_ref() {
            if let Ok(Some(storage)) = window.local_storage()
                && let Ok(Some(saved)) = storage.get_item("P4.locale")
                && is_known(&saved)
            {
                return saved;
            }
            let language = window
                .navigator()
                .language()
                .unwrap_or_default()
                .to_lowercase();
            let base = language.split('-').next().unwrap_or("").to_owned();
            const KNOWN_GOOD: &[&str] = &["en", "es", "ja", "nl", "it", "sl"];
            for candidate in [language, base] {
                if KNOWN_GOOD.contains(&candidate.as_str()) && is_known(&candidate) {
                    return candidate;
                }
            }
        }
        "en".into()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        "en".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn english_messages_are_embedded_and_branded() {
        assert_eq!(t("en", "options.runtimeOptions"), "Runtime Options");
        assert_eq!(
            t("en", "p4.description1"),
            "Converts Scratch projects into HTML files, zip archives, or executable programs for Windows, macOS, and Linux."
        );
        assert!(!t("en", "p4.disclaimer").contains("TurboWarp"));
        assert_eq!(t("en", "missing.key"), "missing.key");
    }

    #[test]
    fn installed_locale_overrides_english_and_falls_back_per_key() {
        assert!(install_locale(
            "ja",
            r#"{"options.runtimeOptions":"ランタイムオプション"}"#
        ));
        assert_eq!(t("ja", "options.runtimeOptions"), "ランタイムオプション");
        // A key missing from the downloaded bundle falls back to English.
        assert_eq!(t("ja", "options.playerOptions"), "Player Options");
        assert!(install_locale(
            "ja",
            r#"{"options.runtimeOptions":"再読み込み"}"#
        ));
        assert_eq!(t("ja", "options.runtimeOptions"), "再読み込み");
        assert!(!install_locale("ja", "not json"));
    }

    #[test]
    fn placeholder_replacement_works() {
        assert_eq!(
            tr("en", "select.unsharedProjectsMore", &[("{link}", "here")]),
            "For more information and workarounds, visit: here"
        );
    }

    #[test]
    fn embedded_locale_files_are_valid_flat_maps() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("locales");
        let mut count = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if !name.ends_with(".json") || name == "locale-names.json" {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap();
            let map: HashMap<String, String> = serde_json::from_str(&text).unwrap();
            assert!(
                map.contains_key("options.package"),
                "{name} lacks options.package"
            );
            assert!(
                map.contains_key("select.loadProject"),
                "{name} lacks select.loadProject"
            );
            // Pointer lock links to the TurboWarp Experiment it is based on.
            for (_, value) in map
                .iter()
                .filter(|(key, _)| *key != "options.pointerlockHelp")
            {
                assert!(!value.contains("TurboWarp"), "{name} still names TurboWarp");
            }
            count += 1;
        }
        assert_eq!(count, 24, "all 24 upstream languages must ship");
    }
}
