// SPDX-License-Identifier: GPL-3.0-only
//! Desktop support for the sprite / costume / backdrop / sound libraries.
//!
//! The Web build lets `@turbowarp/scratch-storage` fetch library assets from
//! `cdn.assets.scratch.mit.edu` through the browser cache (`reference/scratch-gui/src/lib/storage.js`
//! registers the official asset store there). The desktop runtime has no browser, so this module
//! provides the equivalent pieces:
//!
//! - [`fetch_asset`] downloads an asset over HTTPS with a [`DiskCache`],
//! - [`LibraryAssets`] drives the background fetch that keeps the visible library grid supplied,
//! - [`library_command`] turns a library selection into an `scratch-vm` command, reusing the
//!   descriptors that `web/asset-actions.js` / `containers/library-item.jsx` send,
//! - [`CachedAssetLoader`] serves the same disk cache to egui's image loaders.
//!
//! Only compiled for native targets; the Web build keeps its browser storage.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, Sender, TryRecvError, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rw_core::{Command, LibraryKind};
use serde_json::json;

/// `reference/scratch-gui/src/lib/storage.js` `getAssetGetConfig` asset host.
pub const ASSET_HOST: &str = "https://cdn.assets.scratch.mit.edu";

/// `components/library-item/library-item.jsx:142` builds the same URL for thumbnails.
pub fn asset_url(md5ext: &str) -> String {
    let ext = md5ext.rsplit_once('.').map_or("png", |(_, ext)| ext);
    format!("{ASSET_HOST}/internalapi/asset/{md5ext}/get/?x=.{ext}")
}

/// A content-addressed cache under the platform user cache directory.
#[derive(Clone, Debug)]
pub struct DiskCache {
    root: PathBuf,
}

impl DiskCache {
    /// `$XDG_CACHE_HOME/rustwarp/assets` (macOS: `~/Library/Caches/rustwarp/assets`,
    /// Windows: `%LOCALAPPDATA%/rustwarp/assets`).
    pub fn new() -> Option<Self> {
        let root = dirs_cache_root()?.join("rustwarp").join("assets");
        Some(Self { root })
    }

    pub fn with_root(root: PathBuf) -> Self {
        Self { root }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn path_for(&self, md5ext: &str) -> PathBuf {
        // `md5ext` is a hex digest plus an extension; refuse anything that could escape the cache.
        let safe: String = md5ext
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '.' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        self.root.join(safe)
    }

    pub fn load(&self, md5ext: &str) -> Option<Vec<u8>> {
        let bytes = std::fs::read(self.path_for(md5ext)).ok()?;
        (!bytes.is_empty()).then_some(bytes)
    }

    pub fn store(&self, md5ext: &str, bytes: &[u8]) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.root)?;
        let path = self.path_for(md5ext);
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, bytes)?;
        std::fs::rename(tmp, path)
    }
}

/// Platform user cache directory without pulling in another crate.
fn dirs_cache_root() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Library/Caches"))
    }
    #[cfg(windows)]
    {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::env::var_os("XDG_CACHE_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cache")))
    }
}

fn http_get(url: &str) -> Result<Vec<u8>, String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(20)))
        .build()
        .into();
    let mut response = agent
        .get(url)
        .header("User-Agent", "FastWarp")
        .call()
        .map_err(|error| format!("GET {url} failed: {error}"))?;
    response
        .body_mut()
        .with_config()
        .limit(64 * 1024 * 1024)
        .read_to_vec()
        .map_err(|error| format!("GET {url} body failed: {error}"))
}

/// Load an asset from the disk cache, or download and cache it.
pub fn fetch_asset(cache: Option<&DiskCache>, md5ext: &str) -> Result<Vec<u8>, String> {
    if let Some(bytes) = cache.and_then(|cache| cache.load(md5ext)) {
        return Ok(bytes);
    }
    let bytes = http_get(&asset_url(md5ext))?;
    if bytes.is_empty() {
        return Err(format!("empty asset response for {md5ext}"));
    }
    if let Some(cache) = cache
        && let Err(error) = cache.store(md5ext, &bytes)
    {
        log::warn!("[rw-native-library] could not cache {md5ext}: {error}");
    }
    Ok(bytes)
}

// ---------------------------------------------------------------------------
// Library selection -> scratch-vm command
// ---------------------------------------------------------------------------

/// Costume/backdrop descriptor from `src/lib/libraries/costumes.json`.
#[derive(Clone, Debug, PartialEq)]
pub struct LibraryCostume {
    pub name: String,
    pub md5ext: String,
    pub data_format: String,
    pub bitmap_resolution: f64,
    pub rotation_center_x: f64,
    pub rotation_center_y: f64,
}

impl LibraryCostume {
    /// `containers/library-item.jsx` posts this object to `addCostumeFromLibrary`/`addBackdrop`.
    pub fn vm_descriptor(&self) -> serde_json::Value {
        json!({
            "name": self.name,
            "rotationCenterX": self.rotation_center_x,
            "rotationCenterY": self.rotation_center_y,
            "bitmapResolution": self.bitmap_resolution,
            "skinId": serde_json::Value::Null,
        })
    }

    pub fn from_item(item: &rw_gui::modals::data::Item) -> Option<Self> {
        let costume = item.costume.as_ref()?;
        Some(Self {
            name: costume.name.clone(),
            md5ext: costume.md5ext.clone(),
            data_format: costume
                .md5ext
                .rsplit_once('.')
                .map_or("png", |(_, ext)| ext)
                .to_owned(),
            bitmap_resolution: costume.bitmap_resolution,
            rotation_center_x: costume.rotation_center_x,
            rotation_center_y: costume.rotation_center_y,
        })
    }
}

/// Sound descriptor from `src/lib/libraries/sounds.json`.
#[derive(Clone, Debug, PartialEq)]
pub struct LibrarySound {
    pub name: String,
    pub md5ext: String,
    pub data_format: String,
    pub rate: u32,
    pub sample_count: u32,
}

impl LibrarySound {
    pub fn from_item(item: &rw_gui::modals::data::Item) -> Option<Self> {
        let sound = item.sound.as_ref()?;
        Some(Self {
            name: sound.name.clone(),
            md5ext: sound.md5ext.clone(),
            data_format: if sound.data_format.is_empty() {
                sound
                    .md5ext
                    .rsplit_once('.')
                    .map_or("wav", |(_, ext)| ext)
                    .to_owned()
            } else {
                sound.data_format.clone()
            },
            rate: sound.rate,
            sample_count: sound.sample_count,
        })
    }
}

/// A selection made in the library modal.
#[derive(Clone, Debug, PartialEq)]
pub enum LibrarySelection {
    Sprite(serde_json::Value),
    Costume(LibraryCostume),
    Sound(LibrarySound),
}

/// Build the `scratch-vm` command for a library selection.
///
/// Sprite entries are posted with `vm.addSprite` exactly like `containers/library-item.jsx`
/// (the VM reads the sprite's assets from storage, so the sprite JSON is enough); costumes,
/// backdrops and sounds reuse the `addCostumeFromLibrary` / `addBackdrop` / `addSound`
/// descriptors from `web/asset-actions.js` and `web/assets.js`.
pub fn library_command(kind: LibraryKind, selection: &LibrarySelection) -> Option<Command> {
    let raw = |method: &str, args: serde_json::Value| Command::Raw {
        method: method.to_owned(),
        args_json: args.to_string(),
    };
    match (kind, selection) {
        (LibraryKind::Sprite, LibrarySelection::Sprite(sprite)) => {
            let mut sprite = sprite.clone();
            let (x, y) = random_sprite_position();
            if let Some(object) = sprite.as_object_mut() {
                object.insert("x".into(), json!(x));
                object.insert("y".into(), json!(y));
            }
            Some(raw("addSprite", json!([sprite.to_string()])))
        }
        (LibraryKind::Costume, LibrarySelection::Costume(costume)) => Some(raw(
            "addCostumeFromLibrary",
            json!([costume.md5ext, costume.vm_descriptor()]),
        )),
        (LibraryKind::Backdrop, LibrarySelection::Costume(costume)) => {
            Some(raw("addBackdrop", json!([costume.md5ext, costume.vm_descriptor()])))
        }
        (LibraryKind::Sound, LibrarySelection::Sound(sound)) => Some(raw(
            "addSound",
            json!([{
                "format": sound.data_format,
                "md5": sound.md5ext,
                "rate": sound.rate,
                "sampleCount": sound.sample_count,
                "name": sound.name,
            }]),
        )),
        _ => None,
    }
}

/// `lib/randomize-sprite-position.js` (integer position within the default stage margins).
fn random_sprite_position() -> (i64, i64) {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEED: AtomicU64 = AtomicU64::new(0x9E37_79B9_7F4A_7C15);
    let mut x = SEED.fetch_add(0x9E37_79B9_7F4A_7C15, Ordering::Relaxed);
    x ^= x >> 30;
    x = x.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x ^= x >> 27;
    let rx = (x & 0xFFFF) as f64 / 65535.0;
    let ry = ((x >> 16) & 0xFFFF) as f64 / 65535.0;
    (
        ((200.0 * rx) - 100.0).floor() as i64,
        ((100.0 * ry) - 50.0).floor() as i64,
    )
}

// ---------------------------------------------------------------------------
// Background prefetch of visible thumbnails
// ---------------------------------------------------------------------------

/// Result of one prefetch round.
pub struct FetchUpdate {
    /// Newly available assets, keyed by `md5ext`.
    pub loaded: HashMap<String, Vec<u8>>,
    /// Assets that could not be downloaded (removed from the queue so they are not retried).
    pub failed: Vec<String>,
}

/// Downloads library assets on a worker thread so the UI never blocks.
///
/// The library grid shows up to a few dozen 160px cards; each visible card asks for its
/// thumbnail (and the sprite hover animation asks for every costume). Requests are deduplicated
/// and capped via [`LibraryAssets::request_many`].
pub struct LibraryAssets {
    cache: Option<DiskCache>,
    memory: HashMap<String, Vec<u8>>,
    pending: Vec<String>,
    in_flight: usize,
    tx: Sender<(String, Result<Vec<u8>, String>)>,
    rx: Receiver<(String, Result<Vec<u8>, String>)>,
    max_in_flight: usize,
}

impl Default for LibraryAssets {
    fn default() -> Self {
        Self::new(DiskCache::new())
    }
}

impl LibraryAssets {
    pub fn new(cache: Option<DiskCache>) -> Self {
        let (tx, rx) = channel();
        Self {
            cache,
            memory: HashMap::new(),
            pending: Vec::new(),
            in_flight: 0,
            tx,
            rx,
            max_in_flight: 6,
        }
    }

    /// Bytes for `md5ext` if they are already cached in memory.
    pub fn get(&self, md5ext: &str) -> Option<&[u8]> {
        self.memory.get(md5ext).map(Vec::as_slice)
    }

    /// Whether the asset is cached or in flight, so the UI knows not to request it again.
    pub fn knows(&self, md5ext: &str) -> bool {
        self.memory.contains_key(md5ext)
            || self.pending.iter().any(|queued| queued == md5ext)
            || self.in_flight > 0 && self.memory.contains_key(md5ext)
    }

    pub fn request(&mut self, md5ext: &str) {
        self.request_many(std::iter::once(md5ext.to_owned()));
    }

    pub fn request_many(&mut self, md5exts: impl IntoIterator<Item = String>) {
        for md5ext in md5exts {
            if md5ext.is_empty()
                || self.memory.contains_key(&md5ext)
                || self.pending.iter().any(|queued| *queued == md5ext)
            {
                continue;
            }
            self.pending.push(md5ext);
        }
    }

    /// Start queued downloads and collect finished ones. Call once per frame.
    pub fn pump(&mut self) -> FetchUpdate {
        let mut update = FetchUpdate {
            loaded: HashMap::new(),
            failed: Vec::new(),
        };
        // Drain finished downloads.
        loop {
            match self.rx.try_recv() {
                Ok((md5ext, Ok(bytes))) => {
                    self.in_flight = self.in_flight.saturating_sub(1);
                    self.memory.insert(md5ext.clone(), bytes.clone());
                    update.loaded.insert(md5ext, bytes);
                }
                Ok((md5ext, Err(error))) => {
                    self.in_flight = self.in_flight.saturating_sub(1);
                    log::warn!("[rw-native-library] could not load {md5ext}: {error}");
                    update.failed.push(md5ext);
                }
                Err(TryRecvError::Empty) | Err(TryRecvError::Disconnected) => break,
            }
        }
        // Start new downloads, newest requests last so visible cards win.
        while self.in_flight < self.max_in_flight && !self.pending.is_empty() {
            let md5ext = self.pending.remove(0);
            if self.memory.contains_key(&md5ext) {
                continue;
            }
            if let Some(bytes) = self.cache.as_ref().and_then(|cache| cache.load(&md5ext)) {
                self.memory.insert(md5ext.clone(), bytes.clone());
                update.loaded.insert(md5ext, bytes);
                continue;
            }
            let tx = self.tx.clone();
            let cache = self.cache.clone();
            let id = md5ext.clone();
            self.in_flight += 1;
            std::thread::spawn(move || {
                let result = fetch_asset(cache.as_ref(), &id);
                let _ = tx.send((id, result));
            });
        }
        update
    }
}

/// egui `BytesLoader` for Scratch CDN URIs, backed by the same disk cache as the runtime.
///
/// `egui_extras`' HTTP loader only fetches; this loader registers *after* it, so
/// `Context::try_load_bytes` tries HTTP first and this one serves cached copies offline (and
/// keeps a persistent cache the Web build gets from the browser HTTP cache).
pub struct CachedAssetLoader {
    cache: Option<DiskCache>,
    state: Arc<Mutex<LoaderState>>,
}

#[derive(Default)]
struct LoaderState {
    ready: HashMap<String, Vec<u8>>,
    in_flight: HashSet<String>,
}

impl CachedAssetLoader {
    pub fn new() -> Self {
        Self {
            cache: DiskCache::new(),
            state: Arc::new(Mutex::new(LoaderState::default())),
        }
    }

    /// Extract the `md5.ext` part of a `cdn.assets.scratch.mit.edu` URL.
    ///
    /// `asset_url` appends `?x=.ext`, so the id is everything up to `/` or `?`.
    pub fn md5ext(uri: &str) -> Option<String> {
        let rest = uri
            .strip_prefix(ASSET_HOST)?
            .strip_prefix("/internalapi/asset/")?;
        let md5ext = rest.split(['/', '?']).next()?;
        md5ext.contains('.').then(|| md5ext.to_owned())
    }
}

impl Default for CachedAssetLoader {
    fn default() -> Self {
        Self::new()
    }
}

impl egui::load::BytesLoader for CachedAssetLoader {
    fn id(&self) -> &str {
        "rw_native_cached_asset_loader"
    }

    fn load(
        &self,
        ctx: &egui::Context,
        uri: &str,
    ) -> Result<egui::load::BytesPoll, egui::load::LoadError> {
        let Some(md5ext) = Self::md5ext(uri) else {
            return Err(egui::load::LoadError::NotSupported);
        };
        if let Some(bytes) = self
            .state
            .lock()
            .ok()
            .and_then(|state| state.ready.get(uri).cloned())
        {
            return Ok(egui::load::BytesPoll::Ready {
                size: None,
                bytes: bytes.into(),
                mime: None,
            });
        }
        if let Some(bytes) = self.cache.as_ref().and_then(|cache| cache.load(&md5ext)) {
            if let Ok(mut state) = self.state.lock() {
                state.ready.insert(uri.to_owned(), bytes.clone());
            }
            return Ok(egui::load::BytesPoll::Ready {
                size: None,
                bytes: bytes.into(),
                mime: None,
            });
        }
        // Miss: warm the cache in the background, but let the HTTP loader (registered before this
        // one) serve the image this time, exactly like the browser cache does on the Web.
        let should_start = self
            .state
            .lock()
            .map(|mut state| state.in_flight.insert(uri.to_owned()))
            .unwrap_or(false);
        if should_start {
            let cache = self.cache.clone();
            let state = Arc::clone(&self.state);
            let uri = uri.to_owned();
            let ctx = ctx.clone();
            std::thread::spawn(move || {
                let result = fetch_asset(cache.as_ref(), &md5ext);
                if let Ok(mut state) = state.lock() {
                    state.in_flight.remove(&uri);
                    if let Ok(bytes) = result {
                        state.ready.insert(uri, bytes);
                        ctx.request_repaint();
                    }
                }
            });
        }
        // The HTTP loader (registered earlier) serves this image; the background download
        // above only warms the persistent cache for the next run, like the browser cache.
        Err(egui::load::LoadError::NotSupported)
    }

    fn forget(&self, uri: &str) {
        if let Ok(mut state) = self.state.lock() {
            state.ready.remove(uri);
        }
    }

    fn forget_all(&self) {
        if let Ok(mut state) = self.state.lock() {
            state.ready.clear();
        }
    }

    fn byte_size(&self) -> usize {
        self.state
            .lock()
            .map(|state| state.ready.values().map(Vec::len).sum())
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn asset_urls_match_the_official_store() {
        assert_eq!(
            asset_url("809d9b47347a6af2860e7a3a35bce057.svg"),
            "https://cdn.assets.scratch.mit.edu/internalapi/asset/809d9b47347a6af2860e7a3a35bce057.svg/get/?x=.svg"
        );
        assert_eq!(
            asset_url("c04ebf21e5e19342fa1535e4efcdb43b.wav"),
            "https://cdn.assets.scratch.mit.edu/internalapi/asset/c04ebf21e5e19342fa1535e4efcdb43b.wav/get/?x=.wav"
        );
    }

    #[test]
    fn cached_loader_only_claims_scratch_asset_urls() {
        assert_eq!(
            CachedAssetLoader::md5ext(
                "https://cdn.assets.scratch.mit.edu/internalapi/asset/abc.png/get/?x=.png"
            )
            .as_deref(),
            Some("abc.png")
        );
        assert!(CachedAssetLoader::md5ext("https://example.com/abc.png").is_none());
        assert!(CachedAssetLoader::md5ext("bytes://gui/x.png").is_none());
    }

    #[test]
    fn disk_cache_round_trips_and_rejects_path_traversal() {
        let root = std::env::temp_dir().join(format!("rw-library-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let cache = DiskCache::with_root(root.clone());
        assert!(cache.load("abc.png").is_none());
        cache.store("abc.png", b"png-bytes").unwrap();
        assert_eq!(cache.load("abc.png").as_deref(), Some(&b"png-bytes"[..]));
        // Names are sanitised, so a traversal attempt stays inside the cache root.
        cache.store("..%2F..%2Fescape.png", b"safe").unwrap();
        assert_eq!(cache.load("..%2F..%2Fescape.png").as_deref(), Some(&b"safe"[..]));
        // Two distinct, sanitised file names stay inside the cache root.
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn library_selections_build_vm_commands() {
        let costume = LibraryCostume {
            name: "Abby-a".into(),
            md5ext: "809d9b47347a6af2860e7a3a35bce057.svg".into(),
            bitmap_resolution: 1.0,
            rotation_center_x: 31.0,
            rotation_center_y: 100.0,
            data_format: "svg".into(),
        };
        let Command::Raw { method, args_json } =
            library_command(LibraryKind::Costume, &LibrarySelection::Costume(costume.clone()))
                .unwrap()
        else {
            panic!("expected raw command");
        };
        assert_eq!(method, "addCostumeFromLibrary");
        let args: serde_json::Value = serde_json::from_str(&args_json).unwrap();
        assert_eq!(args[0], "809d9b47347a6af2860e7a3a35bce057.svg");
        assert_eq!(args[1]["name"], "Abby-a");
        assert_eq!(args[1]["rotationCenterX"], 31.0);
        assert_eq!(args[1]["bitmapResolution"], 1.0);

        let sound = LibrarySound {
            name: "A Bass".into(),
            md5ext: "c04ebf21e5e19342fa1535e4efcdb43b.wav".into(),
            data_format: "wav".into(),
            rate: 44_100,
            sample_count: 56_320,
        };
        let Command::Raw { method, args_json } =
            library_command(LibraryKind::Sound, &LibrarySelection::Sound(sound)).unwrap()
        else {
            panic!("expected raw command");
        };
        assert_eq!(method, "addSound");
        let args: serde_json::Value = serde_json::from_str(&args_json).unwrap();
        assert_eq!(args[0]["md5"], "c04ebf21e5e19342fa1535e4efcdb43b.wav");
        assert_eq!(args[0]["rate"], 44_100);
        assert_eq!(args[0]["sampleCount"], 56_320);

        let sprite = json!({"name": "Abby", "isStage": false, "costumes": []});
        let Command::Raw { method, args_json } = library_command(
            LibraryKind::Sprite,
            &LibrarySelection::Sprite(sprite),
        )
        .unwrap() else {
            panic!("expected raw command");
        };
        assert_eq!(method, "addSprite");
        let args: serde_json::Value = serde_json::from_str(&args_json).unwrap();
        let posted: serde_json::Value = serde_json::from_str(args[0].as_str().unwrap()).unwrap();
        assert_eq!(posted["name"], "Abby");
        assert!(posted["x"].as_i64().unwrap().abs() <= 100);
        assert!(posted["y"].as_i64().unwrap().abs() <= 50);
    }

    #[test]
    fn memory_cache_deduplicates_requests() {
        let mut assets = LibraryAssets::new(None);
        assets.request("a.png");
        assets.request("a.png");
        assets.request("b.png");
        assert_eq!(assets.pending.len(), 2);
        assert!(assets.get("a.png").is_none());
    }
}
