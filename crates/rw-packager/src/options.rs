//! Packager options, matching TurboWarp Packager's `Packager.DEFAULT_OPTIONS()`.
//!
//! Derived from TurboWarp/packager (MPL-2.0), `src/packager/packager.js`.
//! Changes: written in Rust with serde; unknown object keys are kept on round trips.

use std::collections::BTreeMap;
use std::fmt;
use std::ops::Deref;

use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error as _};
use serde_json::{Map, Value, json};

pub type Extra = Map<String, Value>;

/// A JavaScript number. Integral values serialize as JSON integers (as `JSON.stringify`
/// writes them) and infinities use the extended-JSON string form `"Infinity"`.
#[derive(Clone, Copy, Debug, Default, PartialEq, PartialOrd)]
pub struct JsNumber(pub f64);

impl JsNumber {
    pub const INFINITY: Self = Self(f64::INFINITY);
    pub fn get(self) -> f64 {
        self.0
    }
    pub fn is_infinite(self) -> bool {
        self.0.is_infinite()
    }
}

impl Deref for JsNumber {
    type Target = f64;
    fn deref(&self) -> &f64 {
        &self.0
    }
}

impl From<f64> for JsNumber {
    fn from(value: f64) -> Self {
        Self(value)
    }
}

impl From<i32> for JsNumber {
    fn from(value: i32) -> Self {
        Self(f64::from(value))
    }
}

impl fmt::Display for JsNumber {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.0.is_infinite() {
            if self.0.is_sign_negative() {
                f.write_str("-Infinity")
            } else {
                f.write_str("Infinity")
            }
        } else if self.0.fract() == 0.0 && self.0.abs() < 9_007_199_254_740_992.0 {
            write!(f, "{}", self.0 as i64)
        } else {
            // JavaScript's Number#toString for the remaining finite values.
            write!(f, "{}", self.0)
        }
    }
}

impl Serialize for JsNumber {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let value = self.0;
        if value.is_infinite() {
            if value.is_sign_negative() {
                serializer.serialize_str("-Infinity")
            } else {
                serializer.serialize_str("Infinity")
            }
        } else if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
            serializer.serialize_i64(value as i64)
        } else if value.is_finite() {
            serializer.serialize_f64(value)
        } else {
            // NaN cannot be represented in JSON; JavaScript's JSON.stringify writes null.
            serializer.serialize_none()
        }
    }
}

impl<'de> Deserialize<'de> for JsNumber {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        match value {
            Value::Number(number) => number
                .as_f64()
                .map(Self)
                .ok_or_else(|| D::Error::custom("number is not representable as f64")),
            Value::String(text) => match text.as_str() {
                "Infinity" => Ok(Self(f64::INFINITY)),
                "-Infinity" => Ok(Self(f64::NEG_INFINITY)),
                other => other
                    .parse::<f64>()
                    .map(Self)
                    .map_err(|_| D::Error::custom("invalid number string")),
            },
            _ => Err(D::Error::custom("expected a number")),
        }
    }
}

fn null_image<'de, D: Deserializer<'de>>(deserializer: D) -> Result<(), D::Error> {
    let _ = Value::deserialize(deserializer)?;
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Options {
    pub turbo: bool,
    pub interpolation: bool,
    pub framerate: JsNumber,
    pub high_quality_pen: bool,
    pub max_clones: JsNumber,
    pub fencing: bool,
    pub misc_limits: bool,
    pub stage_width: JsNumber,
    pub stage_height: JsNumber,
    pub resize_mode: String,
    pub autoplay: bool,
    pub username: String,
    pub close_when_stopped: bool,
    pub project_id: String,
    pub custom: Custom,
    pub appearance: Appearance,
    pub loading_screen: LoadingScreen,
    pub controls: Controls,
    pub monitors: Monitors,
    pub compiler: Compiler,
    pub packaged_runtime: bool,
    pub target: String,
    pub app: App,
    pub chunks: Chunks,
    pub cloud_variables: CloudVariables,
    pub cursor: Cursor,
    pub steamworks: Steamworks,
    pub bake_extensions: bool,
    pub max_texture_dimension: JsNumber,
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Custom {
    pub css: String,
    pub js: String,
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Appearance {
    pub background: String,
    pub foreground: String,
    pub accent: String,
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LoadingScreen {
    pub progress_bar: bool,
    pub text: String,
    pub image_mode: String,
    #[serde(deserialize_with = "null_image")]
    pub image: (),
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Controls {
    pub green_flag: Enabled,
    pub stop_all: Enabled,
    pub fullscreen: Enabled,
    pub pause: Enabled,
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Enabled {
    pub enabled: bool,
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Monitors {
    pub editable_lists: bool,
    pub variable_color: String,
    pub list_color: String,
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Compiler {
    pub enabled: bool,
    pub warp_timer: bool,
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct App {
    #[serde(deserialize_with = "null_image")]
    pub icon: (),
    pub package_name: String,
    pub window_title: String,
    pub window_mode: String,
    pub version: String,
    pub escape_behavior: String,
    pub window_controls: String,
    pub background_throttling: bool,
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Chunks {
    pub gamepad: bool,
    pub pointerlock: bool,
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct CloudVariables {
    pub mode: String,
    pub cloud_host: String,
    pub custom: BTreeMap<String, String>,
    pub special_cloud_behaviors: bool,
    pub unsafe_cloud_behaviors: bool,
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Cursor {
    #[serde(rename = "type")]
    pub cursor_type: String,
    #[serde(deserialize_with = "null_image")]
    pub custom: (),
    pub center: Center,
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Center {
    pub x: JsNumber,
    pub y: JsNumber,
    #[serde(flatten)]
    pub extra: Extra,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Steamworks {
    pub app_id: String,
    pub on_error: String,
    #[serde(flatten)]
    pub extra: Extra,
}

impl Default for Options {
    fn default() -> Self {
        // Packager.DEFAULT_OPTIONS() (`src/packager/packager.js:1783-1873`).
        Self {
            turbo: false,
            interpolation: false,
            framerate: JsNumber(30.0),
            high_quality_pen: false,
            max_clones: JsNumber(300.0),
            fencing: true,
            misc_limits: true,
            stage_width: JsNumber(480.0),
            stage_height: JsNumber(360.0),
            resize_mode: "preserve-ratio".into(),
            autoplay: false,
            username: "player####".into(),
            close_when_stopped: false,
            project_id: String::new(),
            custom: Custom::default(),
            appearance: Appearance {
                background: "#000000".into(),
                foreground: "#ffffff".into(),
                accent: "#ff4c4c".into(),
                extra: Extra::new(),
            },
            loading_screen: LoadingScreen {
                progress_bar: true,
                text: String::new(),
                image_mode: "normal".into(),
                image: (),
                extra: Extra::new(),
            },
            controls: Controls::default(),
            monitors: Monitors {
                editable_lists: false,
                variable_color: "#ff8c1a".into(),
                list_color: "#fc662c".into(),
                extra: Extra::new(),
            },
            compiler: Compiler {
                enabled: true,
                warp_timer: false,
                extra: Extra::new(),
            },
            packaged_runtime: true,
            target: "html".into(),
            app: App {
                icon: (),
                package_name: "packaged-project".into(),
                window_title: "Packaged Project".into(),
                window_mode: "window".into(),
                version: "1.0.0".into(),
                escape_behavior: "unfullscreen-only".into(),
                window_controls: "default".into(),
                background_throttling: false,
                extra: Extra::new(),
            },
            chunks: Chunks::default(),
            cloud_variables: CloudVariables {
                mode: "ws".into(),
                cloud_host: "wss://clouddata.turbowarp.org".into(),
                custom: BTreeMap::new(),
                special_cloud_behaviors: false,
                unsafe_cloud_behaviors: false,
                extra: Extra::new(),
            },
            cursor: Cursor {
                cursor_type: "auto".into(),
                custom: (),
                center: Center::default(),
                extra: Extra::new(),
            },
            steamworks: Steamworks {
                app_id: "480".into(),
                on_error: "warning".into(),
                extra: Extra::new(),
            },
            bake_extensions: true,
            max_texture_dimension: JsNumber(2048.0),
            extra: Extra::new(),
        }
    }
}

impl Options {
    pub fn from_json_str(text: &str) -> Result<Self, serde_json::Error> {
        let value: Value = serde_json::from_str(text)?;
        Self::from_value(value)
    }

    /// Parse options on top of the hard-coded defaults, so a partial nested object such as
    /// `{"app":{"windowTitle":"X"}}` still gets the upstream defaults for its siblings. Unknown
    /// keys survive (`deep_merge` keeps every key from both sides).
    pub fn from_value(value: Value) -> Result<Self, serde_json::Error> {
        if !value.is_object() {
            return Err(serde::de::Error::custom("options must be a JSON object"));
        }
        let merged = deep_merge(Self::default().to_value(), value);
        serde_json::from_value(merged)
    }

    pub fn to_value(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| "{}".into())
    }

    /// Older saves stored "almost infinity" as 9999999999 (`PackagerOptions.svelte:43-47`).
    pub fn normalize_legacy(&mut self) {
        if self.max_clones.0 == 9_999_999_999.0 {
            self.max_clones = JsNumber::INFINITY;
        }
    }

    /// Import JSON on top of project defaults. Unknown keys from either side survive.
    pub fn merge_imported(&self, imported: Value) -> Result<Self, String> {
        if !imported.is_object() {
            return Err("settings file is not an object".into());
        }
        let merged = deep_merge(self.to_value(), imported);
        let mut options: Self = serde_json::from_value(merged).map_err(|e| e.to_string())?;
        options.normalize_legacy();
        Ok(options)
    }

    pub fn uses_unsafe_options(&self) -> bool {
        let baseline = Self::default();
        self.custom.css != baseline.custom.css
            || self.custom.js != baseline.custom.js
            || self.cloud_variables.unsafe_cloud_behaviors
                != baseline.cloud_variables.unsafe_cloud_behaviors
    }

    /// `resetOptions(properties)` (`PackagerOptions.svelte:194-207`): restore the listed
    /// dot-separated paths from the project defaults, leaving everything else untouched.
    pub fn reset_paths(&mut self, defaults: &Self, paths: &[&str]) {
        let mut current = self.to_value();
        let base = defaults.to_value();
        for path in paths {
            let parts: Vec<&str> = path.split('.').collect();
            let mut default_value = &base;
            let mut found = true;
            for part in &parts {
                match default_value.get(*part) {
                    Some(value) => default_value = value,
                    None => {
                        found = false;
                        break;
                    }
                }
            }
            if !found {
                continue;
            }
            if parts.len() == 1 {
                if let Some(map) = current.as_object_mut() {
                    map.insert(parts[0].to_owned(), default_value.clone());
                }
                continue;
            }
            let mut target = &mut current;
            let mut missing = false;
            for part in &parts[..parts.len() - 1] {
                let Some(next) = target.get_mut(*part) else {
                    missing = true;
                    break;
                };
                target = next;
            }
            if !missing && let Some(map) = target.as_object_mut() {
                map.insert(parts[parts.len() - 1].to_owned(), default_value.clone());
            }
        }
        if let Ok(options) = serde_json::from_value(current) {
            *self = options;
        }
    }

    /// `resetOptions(Object.keys(options))` plus the project defaults (`resetAll`).
    pub fn reset_all(&mut self, defaults: &Self) {
        *self = defaults.clone();
        self.normalize_legacy();
    }

    /// Project defaults adjusted like `PackagerOptions.svelte:34-41`.
    pub fn project_defaults(
        project_id: Option<&str>,
        unique_id: &str,
        title: &str,
        cloud: &[String],
    ) -> Self {
        let mut defaults = Self::default();
        defaults.project_id = project_id
            .filter(|id| !id.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("p4-{unique_id}"));
        for variable in cloud {
            defaults
                .cloud_variables
                .custom
                .insert(variable.clone(), "ws".into());
        }
        defaults.app.package_name = default_package_name(title);
        defaults.app.window_title = default_window_title(title);
        defaults
    }

    pub fn has_advanced_open(&self, defaults: &Self) -> bool {
        self.compiler.enabled != defaults.compiler.enabled
            || self.compiler.warp_timer != defaults.compiler.warp_timer
            || self.bake_extensions != defaults.bake_extensions
            || self.custom.css != ""
            || self.custom.js != ""
            || self.project_id != defaults.project_id
            || self.packaged_runtime != defaults.packaged_runtime
            || self.max_texture_dimension != defaults.max_texture_dimension
    }
}

fn deep_merge(mut base: Value, over: Value) -> Value {
    match (&mut base, over) {
        (Value::Object(base_map), Value::Object(over_map)) => {
            for (key, value) in over_map {
                if let Some(existing) = base_map.remove(&key) {
                    base_map.insert(key, deep_merge(existing, value));
                } else {
                    base_map.insert(key, value);
                }
            }
            Value::Object(std::mem::take(base_map))
        }
        (_, over) => over,
    }
}

/// `Packager.getDefaultPackageNameFromFileName` (`packager.js:1755-1763`).
pub fn default_package_name(title: &str) -> String {
    let first = title.split('.').next().unwrap_or("");
    // `/gi` keeps only ASCII letters, hyphens and spaces (no digits or underscores).
    let filtered: String = first
        .chars()
        .filter(|ch| ch.is_ascii_alphabetic() || *ch == '-' || *ch == ' ')
        .collect();
    let trimmed = filtered.trim();
    let replaced = trimmed.replace(' ', "-");
    let lower = replaced.to_lowercase();
    if lower.is_empty() {
        "packaged-project".into()
    } else {
        lower
    }
}

/// `Packager.getWindowTitleFromFileName` (`packager.js:1765-1772`).
pub fn default_window_title(title: &str) -> String {
    let mut parts: Vec<&str> = title.split('.').collect();
    if parts.len() > 1 {
        parts.pop();
    }
    let joined = parts.join(".");
    let trimmed = joined.trim();
    if trimmed.is_empty() {
        "Packaged Project".into()
    } else {
        trimmed.to_owned()
    }
}

/// Extract the first run of ASCII digits, like `extractProjectId` (`url-utils.js`).
pub fn extract_project_id(text: &str) -> String {
    let mut digits = String::new();
    for ch in text.chars() {
        if ch.is_ascii_digit() {
            digits.push(ch);
        } else if !digits.is_empty() {
            break;
        }
    }
    digits
}

pub fn is_valid_url(text: &str) -> bool {
    let lower = text.trim().to_ascii_lowercase();
    let rest = if let Some(rest) = lower.strip_prefix("https://") {
        rest
    } else if let Some(rest) = lower.strip_prefix("http://") {
        rest
    } else {
        return false;
    };
    !rest.is_empty() && !rest.starts_with('/') && !rest.chars().any(char::is_whitespace)
}

/// Structural validation used for the red `:invalid` outline on text inputs.
pub fn valid_package_name(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == ' ')
}

pub fn valid_version(value: &str) -> bool {
    let parts: Vec<&str> = value.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.chars().all(|ch| ch.is_ascii_digit()))
}

pub fn valid_cloud_host(value: &str) -> bool {
    let rest = value
        .strip_prefix("wss://")
        .or_else(|| value.strip_prefix("ws://"));
    rest.is_some_and(|rest| !rest.is_empty())
}

pub fn valid_app_id(value: &str) -> bool {
    !value.is_empty() && value.chars().all(|ch| ch.is_ascii_digit())
}

/// Display conditions transcribed from `PackagerOptions.svelte` / `SelectProject.svelte`.
/// Kept as pure functions so the UI and unit tests share the exact same rules.
pub fn other_environments_initially_open(target: &str) -> bool {
    // PackagerOptions.svelte:86-92
    ![
        "html",
        "zip",
        "electron-win32",
        "webview-mac",
        "electron-linux64",
    ]
    .contains(&target)
}

pub fn show_app_section(target: &str) -> bool {
    // PackagerOptions.svelte:865
    target != "html"
}

pub fn can_reset_app_section(target: &str) -> bool {
    // PackagerOptions.svelte:869 (reset is null for targets starting with "zip")
    !target.starts_with("zip")
}

pub fn target_is_electron(target: &str) -> bool {
    target.contains("electron")
}

pub fn target_is_nwjs(target: &str) -> bool {
    target.contains("nwjs")
}

pub fn target_is_wkwebview(target: &str) -> bool {
    target.contains("webview-mac")
}

pub fn steamworks_available(target: &str) -> bool {
    // PackagerOptions.svelte:1017
    ["electron-win64", "electron-linux64", "electron-mac"].contains(&target)
}

pub fn steamworks_mac_warning(target: &str) -> bool {
    target == "electron-mac"
}

pub fn show_custom_username_warning(
    username: &str,
    default_username: &str,
    cloud_count: usize,
) -> bool {
    // PackagerOptions.svelte:410-414
    username != default_username && cloud_count != 0
}

pub fn show_autoplay_hint(autoplay: bool) -> bool {
    autoplay
}

pub fn show_loading_image_mode(has_loading_image: bool) -> bool {
    has_loading_image
}

pub fn show_custom_cursor_options(cursor_type: &str) -> bool {
    cursor_type == "custom"
}

pub fn show_custom_cloud_variables(mode: &str) -> bool {
    mode == "custom"
}

pub fn show_cloud_host(mode: &str) -> bool {
    mode == "ws" || mode == "custom"
}

pub fn show_unsafe_cloud_warning(unsafe_cloud_behaviors: bool) -> bool {
    unsafe_cloud_behaviors
}

pub fn cloud_section_has_reset(cloud_count: usize) -> bool {
    cloud_count > 0
}

/// Sample options used by the placeholder host and tests.
pub fn sample_cloud_defaults() -> Value {
    json!({ "☁ score": "ws", "☁ high score": "ws" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_match_upstream() {
        let options = Options::default();
        let value = options.to_value();
        assert_eq!(value["framerate"], json!(30));
        assert_eq!(value["maxClones"], json!(300));
        assert_eq!(value["fencing"], json!(true));
        assert_eq!(value["miscLimits"], json!(true));
        assert_eq!(value["stageWidth"], json!(480));
        assert_eq!(value["stageHeight"], json!(360));
        assert_eq!(value["username"], json!("player####"));
        assert_eq!(value["appearance"]["accent"], json!("#ff4c4c"));
        assert_eq!(value["loadingScreen"]["progressBar"], json!(true));
        assert_eq!(value["loadingScreen"]["image"], Value::Null);
        assert_eq!(value["controls"]["greenFlag"]["enabled"], json!(false));
        assert_eq!(value["monitors"]["variableColor"], json!("#ff8c1a"));
        assert_eq!(value["compiler"]["enabled"], json!(true));
        assert_eq!(value["packagedRuntime"], json!(true));
        assert_eq!(value["app"]["icon"], Value::Null);
        assert_eq!(value["app"]["packageName"], json!("packaged-project"));
        assert_eq!(value["app"]["windowTitle"], json!("Packaged Project"));
        assert_eq!(value["app"]["version"], json!("1.0.0"));
        assert_eq!(
            value["cloudVariables"]["cloudHost"],
            json!("wss://clouddata.turbowarp.org")
        );
        assert_eq!(value["cursor"]["custom"], Value::Null);
        assert_eq!(value["steamworks"]["appId"], json!("480"));
        assert_eq!(value["steamworks"]["onError"], json!("warning"));
        assert_eq!(value["bakeExtensions"], json!(true));
        assert_eq!(value["maxTextureDimension"], json!(2048));
    }

    #[test]
    fn infinity_round_trips_as_extended_json_string() {
        let mut options = Options::default();
        options.max_clones = JsNumber::INFINITY;
        let text = options.to_json();
        assert!(text.contains("\"maxClones\":\"Infinity\""));
        let parsed = Options::from_json_str(&text).unwrap();
        assert!(parsed.max_clones.is_infinite());
        let plain = Options::from_json_str(r#"{"maxClones":300}"#).unwrap();
        assert_eq!(plain.max_clones, JsNumber(300.0));
    }

    #[test]
    fn options_round_trip_and_keep_unknown_keys() {
        let input = json!({
            "turbo": true,
            "framerate": 60,
            "maxClones": "Infinity",
            "target": "electron-win64",
            "app": {
                "windowTitle": "My Game",
                "packageName": "my-game",
                "icon": null,
                "futureAppOption": {"nested": [1, 2, 3]}
            },
            "cloudVariables": {
                "mode": "custom",
                "custom": {"☁ score": "local"},
                "futureCloudOption": true
            },
            "unknownTopLevel": "keep me"
        });
        let options = Options::from_value(input.clone()).unwrap();
        assert!(options.turbo);
        assert_eq!(options.framerate, JsNumber(60.0));
        assert!(options.max_clones.is_infinite());
        assert_eq!(options.target, "electron-win64");
        assert_eq!(
            options
                .cloud_variables
                .custom
                .get("☁ score")
                .map(String::as_str),
            Some("local")
        );
        let output = options.to_value();
        assert_eq!(output["unknownTopLevel"], json!("keep me"));
        assert_eq!(
            output["app"]["futureAppOption"],
            json!({"nested": [1, 2, 3]})
        );
        assert_eq!(output["cloudVariables"]["futureCloudOption"], json!(true));
        assert_eq!(output["app"]["icon"], Value::Null);
        // Other defaults filled in.
        assert_eq!(output["fencing"], json!(true));
        assert_eq!(output["app"]["version"], json!("1.0.0"));
        // Round trip again without drift.
        let again = Options::from_value(output).unwrap();
        assert_eq!(again, options);
    }

    #[test]
    fn images_in_options_are_always_null() {
        let options = Options::from_value(json!({
            "app": {"icon": "blob:should-be-ignored"},
            "cursor": {"custom": {"not": "serializable"}},
            "loadingScreen": {"image": 42}
        }))
        .unwrap();
        let out = options.to_value();
        assert_eq!(out["app"]["icon"], Value::Null);
        assert_eq!(out["cursor"]["custom"], Value::Null);
        assert_eq!(out["loadingScreen"]["image"], Value::Null);
    }

    #[test]
    fn merge_imported_fills_defaults_and_keeps_unknowns() {
        let defaults =
            Options::project_defaults(Some("123"), "#123", "My Project.sb3", &["☁ score".into()]);
        assert_eq!(defaults.app.package_name, "my-project");
        assert_eq!(defaults.app.window_title, "My Project");
        let imported = json!({
            "turbo": true,
            "app": {"windowTitle": "Imported", "mystery": 7},
            "mysteryTop": "x"
        });
        let options = defaults.merge_imported(imported).unwrap();
        assert!(options.turbo);
        assert_eq!(options.app.window_title, "Imported");
        // Missing keys come from project defaults, not the raw hard-coded defaults.
        assert_eq!(options.project_id, "123");
        assert_eq!(options.app.package_name, "my-project");
        assert_eq!(
            options
                .cloud_variables
                .custom
                .get("☁ score")
                .map(String::as_str),
            Some("ws")
        );
        assert_eq!(options.app.extra.get("mystery"), Some(&json!(7)));
        assert_eq!(options.extra.get("mysteryTop"), Some(&json!("x")));
        // Leaving out a known key does not wipe a default.
        assert_eq!(options.fencing, true);
    }

    #[test]
    fn legacy_almost_infinity_becomes_infinity() {
        let mut options = Options::from_value(json!({"maxClones": 9_999_999_999_i64})).unwrap();
        assert!(!options.max_clones.is_infinite());
        options.normalize_legacy();
        assert!(options.max_clones.is_infinite());
        let imported = Options::default()
            .merge_imported(json!({"maxClones": 9_999_999_999_i64}))
            .unwrap();
        assert!(imported.max_clones.is_infinite());
    }

    #[test]
    fn reset_paths_restores_only_requested_fields() {
        let defaults =
            Options::project_defaults(Some("42"), "#42", "Demo.sb3", &["☁ score".into()]);
        let mut options = defaults.clone();
        options.turbo = true;
        options.framerate = JsNumber(60.0);
        options.app.window_title = "Changed".into();
        options.loading_screen.text = "Loading".into();
        options.loading_screen.progress_bar = false;
        options.cloud_variables.mode = "local".into();
        options.extra.insert("keep".into(), json!(true));
        options.reset_paths(
            &defaults,
            &["turbo", "framerate", "loadingScreen", "app.windowTitle"],
        );
        assert!(!options.turbo);
        assert_eq!(options.framerate, JsNumber(30.0));
        assert_eq!(options.app.window_title, "Demo");
        assert_eq!(options.loading_screen.text, "");
        assert!(options.loading_screen.progress_bar);
        // Not listed: stays modified.
        assert_eq!(options.cloud_variables.mode, "local");
        assert_eq!(options.extra.get("keep"), Some(&json!(true)));
        // Target defaults survive the path reset.
        assert_eq!(options.project_id, "42");
        let text = options.to_json();
        assert!(text.contains("\"keep\":true"));
    }

    #[test]
    fn reset_all_returns_to_project_defaults() {
        let defaults =
            Options::project_defaults(Some("42"), "#42", "Demo.sb3", &["☁ score".into()]);
        let mut options = defaults
            .merge_imported(json!({"turbo": true, "extraField": 1}))
            .unwrap();
        options.reset_all(&defaults);
        assert!(!options.turbo);
        assert_eq!(options.project_id, "42");
        assert_eq!(options.app.package_name, "demo");
        assert!(options.extra.is_empty());
    }

    #[test]
    fn sql_flavoured_names_follow_upstream_rules() {
        assert_eq!(default_package_name("Hello World!.sb3"), "hello-world");
        assert_eq!(default_package_name("Project 123.sb3"), "project");
        assert_eq!(default_package_name("  .sb3"), "packaged-project");
        assert_eq!(default_package_name(""), "packaged-project");
        assert_eq!(default_window_title("hello.world.sb3"), "hello.world");
        assert_eq!(default_window_title(""), "Packaged Project");
        assert_eq!(
            extract_project_id("https://scratch.mit.edu/projects/60917032"),
            "60917032"
        );
        assert_eq!(extract_project_id("abc123def456"), "123");
        assert_eq!(extract_project_id("no digits"), "");
        assert!(is_valid_url("https://example.com/a.sb3"));
        assert!(!is_valid_url("ftp://example.com"));
        assert!(valid_package_name("My-Game_1"));
        assert!(!valid_package_name("bad/name"));
        assert!(valid_version("1.2.3"));
        assert!(!valid_version("1.2"));
        assert!(valid_cloud_host("wss://example.com"));
        assert!(!valid_cloud_host("https://example.com"));
        assert!(valid_app_id("480"));
    }

    #[test]
    fn unsafe_options_detects_custom_code_and_cloud_flag() {
        let mut options = Options::default();
        assert!(!options.uses_unsafe_options());
        options.custom.js = "alert(1)".into();
        assert!(options.uses_unsafe_options());
        options.custom.js.clear();
        options.cloud_variables.unsafe_cloud_behaviors = true;
        assert!(options.uses_unsafe_options());
    }

    #[test]
    fn advanced_open_matches_initial_upstream_rule() {
        let defaults = Options::project_defaults(None, "#1", "Demo", &[]);
        let mut options = defaults.clone();
        assert!(!options.has_advanced_open(&defaults));
        options.custom.css = "body{}".into();
        assert!(options.has_advanced_open(&defaults));
    }

    #[test]
    fn display_conditions_match_packager_options() {
        // Other environments / environment details open by default.
        for target in [
            "html",
            "zip",
            "electron-win32",
            "webview-mac",
            "electron-linux64",
        ] {
            assert!(!other_environments_initially_open(target), "{target}");
        }
        for target in [
            "electron-win64",
            "nwjs-mac",
            "zip-one-asset",
            "webview-future",
        ] {
            assert!(other_environments_initially_open(target), "{target}");
        }
        // Application Settings card only appears outside Plain HTML; zip gets no reset button.
        assert!(!show_app_section("html"));
        assert!(show_app_section("zip"));
        assert!(show_app_section("zip-one-asset"));
        assert!(show_app_section("electron-win64"));
        assert!(!can_reset_app_section("zip"));
        assert!(!can_reset_app_section("zip-one-asset"));
        assert!(can_reset_app_section("electron-win64"));
        // Target-specific blocks.
        assert!(target_is_electron("electron-win32"));
        assert!(target_is_electron("electron-linux-arm64"));
        assert!(!target_is_electron("nwjs-win64"));
        assert!(target_is_nwjs("nwjs-mac"));
        assert!(target_is_wkwebview("webview-mac"));
        // Steamworks extension.
        assert!(steamworks_available("electron-win64"));
        assert!(steamworks_available("electron-linux64"));
        assert!(steamworks_available("electron-mac"));
        for target in [
            "html",
            "electron-win32",
            "electron-linux-arm64",
            "nwjs-win64",
            "webview-mac",
            "zip",
        ] {
            assert!(!steamworks_available(target), "{target}");
        }
        assert!(steamworks_mac_warning("electron-mac"));
        assert!(!steamworks_mac_warning("electron-win64"));
        // Warnings and conditional rows.
        assert!(show_custom_username_warning("alice", "player####", 1));
        assert!(!show_custom_username_warning("player####", "player####", 1));
        assert!(!show_custom_username_warning("alice", "player####", 0));
        assert!(show_autoplay_hint(true));
        assert!(!show_autoplay_hint(false));
        assert!(show_loading_image_mode(true));
        assert!(show_custom_cursor_options("custom"));
        assert!(!show_custom_cursor_options("auto"));
        assert!(show_custom_cloud_variables("custom"));
        assert!(!show_custom_cloud_variables("ws"));
        assert!(show_cloud_host("ws"));
        assert!(show_cloud_host("custom"));
        assert!(!show_cloud_host("local"));
        assert!(!show_cloud_host(""));
        assert!(show_unsafe_cloud_warning(true));
        assert!(!show_unsafe_cloud_warning(false));
        assert!(cloud_section_has_reset(2));
        assert!(!cloud_section_has_reset(0));
    }
}
