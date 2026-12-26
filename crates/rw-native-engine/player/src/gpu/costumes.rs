//! Lazy GPU texture cache for project costumes.
//!
//! Costumes are decoded (PNG/JPEG/GIF/BMP) or rasterized (SVG via resvg at power-of-two mip scales)
//! on background worker threads when first shown, using `render_cpu`'s `CostumeCatalog` so no extra copy
//! of the `.sb3` assets is kept in memory. While a new size decodes, the nearest cached size of the same
//! costume is drawn; a sprite is never drawn with another costume's picture.

use rw_native_engine::render_cpu::{CostumeCatalog, DecodedPicture};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex};

/// Default GPU texture memory budget (256 MiB) before evicting least-recently-used textures.
const DEFAULT_BUDGET_BYTES: usize = 256 << 20;
const DEFAULT_MAX_TEXTURES: usize = 512;
const WORKER_STACK: usize = 16 << 20;

pub struct GpuTexture {
    pub _texture: wgpu::Texture,
    pub bg_nearest: wgpu::BindGroup,
    pub bg_linear: wgpu::BindGroup,
    pub bytes: usize,
    pub last_used: u64,
}

impl GpuTexture {
    #[inline]
    pub fn bind_group(&self, nearest: bool) -> &wgpu::BindGroup {
        if nearest {
            &self.bg_nearest
        } else {
            &self.bg_linear
        }
    }
}

struct DecodeReq {
    epoch: u64,
    id: u32,
    scale: f64,
    catalog: CostumeCatalog,
}

struct DecodeRes {
    epoch: u64,
    id: u32,
    scale_bits: u64,
    picture: Option<Arc<DecodedPicture>>,
}

#[derive(Default)]
struct Queue {
    pending: VecDeque<DecodeReq>,
    closed: bool,
}

struct Workers {
    queue: Arc<(Mutex<Queue>, Condvar)>,
    results: Receiver<DecodeRes>,
    on_ready: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
    handles: Vec<std::thread::JoinHandle<()>>,
}

impl Workers {
    fn new(on_ready: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>) -> Self {
        let queue = Arc::new((Mutex::new(Queue::default()), Condvar::new()));
        let (tx, rx): (Sender<DecodeRes>, Receiver<DecodeRes>) = mpsc::channel();
        let count = std::thread::available_parallelism()
            .map_or(1, |n| n.get())
            .clamp(1, 2);
        let mut handles = Vec::with_capacity(count);
        for i in 0..count {
            let queue = queue.clone();
            let tx = tx.clone();
            let on_ready = on_ready.clone();
            let builder = std::thread::Builder::new()
                .name(format!("costume-decode-{i}"))
                .stack_size(WORKER_STACK);
            if let Ok(handle) = builder.spawn(move || worker_loop(queue, tx, on_ready)) {
                handles.push(handle);
            }
        }
        Workers {
            queue,
            results: rx,
            on_ready,
            handles,
        }
    }

    fn enqueue(&self, req: DecodeReq) {
        let mut q = self.queue.0.lock().unwrap_or_else(|e| e.into_inner());
        q.pending.push_back(req);
        self.queue.1.notify_one();
    }

    fn clear_pending(&self) {
        self.queue
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending
            .clear();
    }
}

impl Drop for Workers {
    fn drop(&mut self) {
        {
            let mut q = self.queue.0.lock().unwrap_or_else(|e| e.into_inner());
            q.closed = true;
            q.pending.clear();
        }
        self.queue.1.notify_all();
        for handle in self.handles.drain(..) {
            let _ = handle.join();
        }
    }
}

fn worker_loop(
    queue: Arc<(Mutex<Queue>, Condvar)>,
    tx: Sender<DecodeRes>,
    on_ready: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
) {
    loop {
        let req = {
            let mut q = queue.0.lock().unwrap_or_else(|e| e.into_inner());
            while q.pending.is_empty() && !q.closed {
                q = queue.1.wait(q).unwrap_or_else(|e| e.into_inner());
            }
            if q.closed {
                return;
            }
            q.pending.pop_front()
        };
        let Some(req) = req else { continue };
        let picture = req.catalog.decode(req.id, req.scale);
        let _ = tx.send(DecodeRes {
            epoch: req.epoch,
            id: req.id,
            scale_bits: req.scale.to_bits(),
            picture,
        });
        if let Some(cb) = on_ready
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .cloned()
        {
            cb();
        }
    }
}

pub struct CostumeStore {
    catalog: Option<CostumeCatalog>,
    epoch: u64,
    workers: Option<Workers>,
    on_ready: Arc<Mutex<Option<Arc<dyn Fn() + Send + Sync>>>>,
    textures: HashMap<(u32, u64), GpuTexture>,
    by_costume: HashMap<u32, Vec<u64>>,
    in_flight: HashSet<(u32, u64)>,
    failed: HashSet<(u32, u64)>,
    total_bytes: usize,
    budget_bytes: usize,
    max_textures: usize,
}

impl CostumeStore {
    pub fn new() -> Self {
        CostumeStore {
            catalog: None,
            epoch: 0,
            workers: None,
            on_ready: Arc::new(Mutex::new(None)),
            textures: HashMap::new(),
            by_costume: HashMap::new(),
            in_flight: HashSet::new(),
            failed: HashSet::new(),
            total_bytes: 0,
            budget_bytes: DEFAULT_BUDGET_BYTES,
            max_textures: DEFAULT_MAX_TEXTURES,
        }
    }

    pub fn set_on_ready(&mut self, cb: Arc<dyn Fn() + Send + Sync>) {
        *self.on_ready.lock().unwrap_or_else(|e| e.into_inner()) = Some(cb);
    }

    #[cfg(test)]
    pub fn set_limits(&mut self, budget_bytes: usize, max_textures: usize) {
        self.budget_bytes = budget_bytes;
        self.max_textures = max_textures;
    }

    pub fn catalog(&self) -> Option<&CostumeCatalog> {
        self.catalog.as_ref()
    }

    #[cfg(test)]
    pub fn texture_count(&self) -> usize {
        self.textures.len()
    }

    #[cfg(test)]
    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    /// Replaces the project's costumes, dropping all previous GPU textures.
    pub fn set_catalog(&mut self, catalog: CostumeCatalog) {
        self.epoch = self.epoch.wrapping_add(1);
        self.catalog = Some(catalog);
        if let Some(workers) = &self.workers {
            workers.clear_pending();
        }
        self.textures.clear();
        self.by_costume.clear();
        self.in_flight.clear();
        self.failed.clear();
        self.total_bytes = 0;
    }

    /// Drops GPU resources after device loss while keeping the catalog so textures re-upload on demand.
    pub fn clear_gpu(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        if let Some(workers) = &self.workers {
            workers.clear_pending();
        }
        self.textures.clear();
        self.by_costume.clear();
        self.in_flight.clear();
        self.failed.clear();
        self.total_bytes = 0;
    }

    fn ensure_workers(&mut self) -> &Workers {
        if self.workers.is_none() {
            self.workers = Some(Workers::new(self.on_ready.clone()));
        }
        self.workers.as_ref().unwrap()
    }

    fn enqueue(&mut self, id: u32, scale: f64) {
        let key = (id, scale.to_bits());
        if self.textures.contains_key(&key)
            || self.in_flight.contains(&key)
            || self.failed.contains(&key)
        {
            return;
        }
        let Some(catalog) = self.catalog.clone() else {
            return;
        };
        let epoch = self.epoch;
        self.in_flight.insert(key);
        let workers = self.ensure_workers();
        if workers.handles.is_empty() {
            // Fallback if OS refused to spawn worker threads.
            self.in_flight.remove(&key);
            return;
        }
        workers.enqueue(DecodeReq {
            epoch,
            id,
            scale,
            catalog,
        });
    }

    /// Uploads any pictures that background threads have finished decoding.
    /// Returns `true` if at least one texture was uploaded.
    pub fn drain_ready(
        &mut self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        layout: &wgpu::BindGroupLayout,
        nearest: &wgpu::Sampler,
        linear: &wgpu::Sampler,
        frame: u64,
    ) -> bool {
        let mut uploaded = false;
        let mut done = Vec::new();
        if let Some(workers) = &self.workers {
            while let Ok(res) = workers.results.try_recv() {
                done.push(res);
            }
        }
        for res in done {
            if self.accept_result(res, device, queue, layout, nearest, linear, frame) {
                uploaded = true;
            }
        }
        uploaded
    }

    /// Ensures every `(id, scale)` in `wanted` is decoded and uploaded before returning
    /// (used for the first frame, off-screen rendering, and pen stamps).
    pub fn ensure_sync(
        &mut self,
        wanted: &[(u32, f64)],
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        layout: &wgpu::BindGroupLayout,
        nearest: &wgpu::Sampler,
        linear: &wgpu::Sampler,
        frame: u64,
    ) {
        if wanted.is_empty() || self.catalog.is_none() {
            return;
        }
        for &(id, scale) in wanted {
            self.enqueue(id, scale);
        }
        loop {
            let waiting = wanted
                .iter()
                .any(|&(id, scale)| self.in_flight.contains(&(id, scale.to_bits())));
            if !waiting {
                break;
            }
            let res = match &self.workers {
                Some(workers) if !workers.handles.is_empty() => workers.results.recv().ok(),
                _ => None,
            };
            let Some(res) = res else { break };
            self.accept_result(res, device, queue, layout, nearest, linear, frame);
        }
        // If worker threads could not be spawned, decode any still-missing entries inline.
        for &(id, scale) in wanted {
            let key = (id, scale.to_bits());
            if !self.textures.contains_key(&key) && !self.failed.contains(&key) {
                let pic = self.catalog.as_ref().and_then(|c| c.decode(id, scale));
                let res = DecodeRes {
                    epoch: self.epoch,
                    id,
                    scale_bits: key.1,
                    picture: pic,
                };
                self.accept_result(res, device, queue, layout, nearest, linear, frame);
            }
        }
    }

    fn accept_result(
        &mut self,
        res: DecodeRes,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        layout: &wgpu::BindGroupLayout,
        nearest: &wgpu::Sampler,
        linear: &wgpu::Sampler,
        frame: u64,
    ) -> bool {
        if res.epoch != self.epoch {
            return false;
        }
        let key = (res.id, res.scale_bits);
        self.in_flight.remove(&key);
        let Some(picture) = res.picture else {
            self.failed.insert(key);
            return false;
        };
        let (raw_w, raw_h) = picture.raw_size();
        if raw_w == 0 || raw_h == 0 {
            self.failed.insert(key);
            return false;
        }
        let max_dim = device.limits().max_texture_dimension_2d as usize;
        let (w, h, rgba_owned);
        let rgba: &[u8] = if raw_w <= max_dim && raw_h <= max_dim {
            (w, h) = (raw_w as u32, raw_h as u32);
            &picture.rgba
        } else {
            // Downscale oversized bitmaps to fit the GPU's texture limit rather than panicking.
            let ratio = (raw_w as f64 / max_dim as f64).max(raw_h as f64 / max_dim as f64);
            let nw = ((raw_w as f64 / ratio).floor() as usize).clamp(1, max_dim);
            let nh = ((raw_h as f64 / ratio).floor() as usize).clamp(1, max_dim);
            rgba_owned = downscale_nearest(&picture.rgba, raw_w, raw_h, nw, nh);
            (w, h) = (nw as u32, nh as u32);
            &rgba_owned
        };
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("costume"),
            size: wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            rgba,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(w * 4),
                rows_per_image: Some(h),
            },
            wgpu::Extent3d {
                width: w,
                height: h,
                depth_or_array_layers: 1,
            },
        );
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let bg = |sampler: &wgpu::Sampler| {
            device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("costume-bg"),
                layout,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(sampler),
                    },
                ],
            })
        };
        let bytes = w as usize * h as usize * 4;
        if let Some(old) = self.textures.insert(
            key,
            GpuTexture {
                _texture: texture,
                bg_nearest: bg(nearest),
                bg_linear: bg(linear),
                bytes,
                last_used: frame,
            },
        ) {
            self.total_bytes = self.total_bytes.saturating_sub(old.bytes);
        }
        self.total_bytes += bytes;
        let scales = self.by_costume.entry(res.id).or_default();
        if !scales.contains(&res.scale_bits) {
            scales.push(res.scale_bits);
        }
        true
    }

    /// Returns the requested `(id, scale)` texture key if ready, or else queues it in the background
    /// and returns the nearest already-uploaded size of the SAME costume (never another costume).
    pub fn resolve(&mut self, id: u32, scale: f64, frame: u64) -> Option<(u32, u64)> {
        let key = (id, scale.to_bits());
        if let Some(tex) = self.textures.get_mut(&key) {
            tex.last_used = frame;
            return Some(key);
        }
        self.enqueue(id, scale);
        let best_bits = self.nearest_scale(id, scale)?;
        let fallback_key = (id, best_bits);
        if let Some(tex) = self.textures.get_mut(&fallback_key) {
            tex.last_used = frame;
            return Some(fallback_key);
        }
        None
    }

    #[inline]
    pub fn get(&self, key: (u32, u64)) -> Option<&GpuTexture> {
        self.textures.get(&key)
    }

    /// Finds the uploaded mip scale of `id` closest in log-space to `target`, preferring sharper on ties.
    fn nearest_scale(&self, id: u32, target: f64) -> Option<u64> {
        let scales = self.by_costume.get(&id)?;
        let target_log = target.max(1e-6).log2();
        scales.iter().copied().min_by(|&a, &b| {
            let sa = f64::from_bits(a).max(1e-6);
            let sb = f64::from_bits(b).max(1e-6);
            let da = (sa.log2() - target_log).abs();
            let db = (sb.log2() - target_log).abs();
            da.total_cmp(&db).then_with(|| sb.total_cmp(&sa))
        })
    }

    /// Evicts least-recently-used textures from earlier frames when over budget.
    pub fn evict(&mut self, current_frame: u64) {
        while self.total_bytes > self.budget_bytes || self.textures.len() > self.max_textures {
            let oldest = self
                .textures
                .iter()
                .filter(|(_, tex)| tex.last_used < current_frame)
                .min_by_key(|(_, tex)| tex.last_used)
                .map(|(&key, _)| key);
            let Some(key) = oldest else { break };
            if let Some(removed) = self.textures.remove(&key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes);
            }
            if let Some(scales) = self.by_costume.get_mut(&key.0) {
                scales.retain(|&s| s != key.1);
                if scales.is_empty() {
                    self.by_costume.remove(&key.0);
                }
            }
        }
    }
}

fn downscale_nearest(src: &[u8], sw: usize, sh: usize, dw: usize, dh: usize) -> Vec<u8> {
    let mut out = vec![0u8; dw * dh * 4];
    for y in 0..dh {
        let sy = (y * sh) / dh;
        for x in 0..dw {
            let sx = (x * sw) / dw;
            let di = (y * dw + x) * 4;
            let si = (sy * sw + sx) * 4;
            out[di..di + 4].copy_from_slice(&src[si..si + 4]);
        }
    }
    out
}
