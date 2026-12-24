//! The compiler's info JSON (`engine/docs/architecture.md`), with the values that projects write themselves
//! read leniently: a number may be a text, and anything may be missing.

use serde::{Deserialize, Deserializer};

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Info {
    pub config: Config,
    pub targets: Vec<TargetInfo>,
    pub scripts: Vec<ScriptInfo>,
    /// Addresses of the previous values of edge-activated hats.
    pub edges: Vec<u32>,
    pub unsupported: Vec<String>,
    /// Whether a script has one of the debugger's "log", "warn" and "error" blocks.
    pub logs: bool,
}

#[derive(Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Config {
    #[serde(deserialize_with = "number")]
    pub framerate: f64,
    pub turbo: bool,
    pub hq: bool,
    #[serde(deserialize_with = "number")]
    pub max_clones: f64,
    pub fencing: bool,
    pub misc_limits: bool,
    #[serde(deserialize_with = "number")]
    pub width: f64,
    #[serde(deserialize_with = "number")]
    pub height: f64,
}

impl Default for Config {
    fn default() -> Self {
        Config { framerate: 30.0, turbo: false, hq: false, max_clones: 300.0, fencing: true, misc_limits: true, width: 480.0, height: 360.0 }
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TargetInfo {
    pub name: String,
    pub is_stage: bool,
    pub ptr: u32,
    pub vars: u32,
    pub vars_size: u32,
    #[serde(deserialize_with = "number")]
    pub layer_order: f64,
    pub costumes: Vec<CostumeInfo>,
    pub costume_base: u32,
    pub sounds: Vec<SoundInfo>,
    pub variables: Vec<VariableInfo>,
    pub lists: Vec<VariableInfo>,
    #[serde(deserialize_with = "number")]
    pub tempo: f64,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct CostumeInfo {
    pub name: String,
    pub md5ext: String,
    #[serde(rename = "dataFormat")]
    pub format: String,
    #[serde(deserialize_with = "number")]
    pub cx: f64,
    #[serde(deserialize_with = "number")]
    pub cy: f64,
    #[serde(deserialize_with = "number")]
    pub res: f64,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SoundInfo {
    pub name: String,
    pub md5ext: String,
    #[serde(deserialize_with = "number")]
    pub rate: f64,
    #[serde(deserialize_with = "number")]
    pub sample_count: f64,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct VariableInfo {
    pub name: String,
    pub addr: u32,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
pub struct ScriptInfo {
    pub target: u32,
    pub hat: String,
    pub arg: String,
    pub func: i32,
    pub frame: u32,
}

/// JavaScript's `+value || 0`, near enough for what stands in project files.
fn number<'de, D: Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    let n = match serde_json::Value::deserialize(d)? {
        serde_json::Value::Number(n) => n.as_f64().unwrap_or(0.0),
        serde_json::Value::String(s) => s.trim().parse().unwrap_or(0.0),
        serde_json::Value::Bool(b) => b as u8 as f64,
        _ => 0.0,
    };
    Ok(if n.is_finite() { n } else { 0.0 })
}

impl Info {
    pub fn parse(json: &[u8]) -> anyhow::Result<Info> {
        // Half a surrogate pair in a name makes the text invalid; the project should run all the same.
        serde_json::from_slice(json).or_else(|_| serde_json::from_str(&String::from_utf8_lossy(json))).map_err(|e| anyhow::anyhow!("the compiler produced invalid info JSON: {e}"))
    }
}
