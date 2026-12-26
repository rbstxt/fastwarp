//! Draws pictures of the stage on the GPU, on a thread of its own.
//!
//! `Painter` owns the wgpu device, queue and (when drawing to a window) surface. It keeps three
//! instanced pipelines: pen lines (ten floats directly from the runtime's buffer), sprites/stamps
//! with the seven Scratch graphic effects, and plain/textured quads for the pen blit, speech
//! bubbles and UI overlay.

pub mod bubbles;
pub mod costumes;

use crate::picture::{Line, Look, Picture, Stamp};
use anyhow::{Context, Result, anyhow};
use bubbles::BubbleCache;
use bytemuck::{Pod, Zeroable};
use costumes::CostumeStore;
use rw_native_engine::render::Bounds;
use rw_native_engine::render_cpu::{Affine, CostumeCatalog, Pose, convert_effects};
use std::collections::HashMap;
use std::ops::Range;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};

const STAGE_WGSL: &str = include_str!("shaders.wgsl");

const QUAD_WGSL: &str = r#"
@group(0) @binding(0) var u_tex: texture_2d<f32>;
@group(0) @binding(1) var u_sampler: sampler;

struct QuadInstance {
    // NDC (left, bottom, right, top)
    @location(0) ndc_rect: vec4<f32>,
    // UV (u0, v0, u1, v1)
    @location(1) uv_rect: vec4<f32>,
    // Premultiplied RGBA color or tint
    @location(2) color: vec4<f32>,
};

struct QuadOut {
    @builtin(position) clip_position: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) @interpolate(flat) color: vec4<f32>,
};

@vertex
fn vs_quad(@builtin(vertex_index) vi: u32, in: QuadInstance) -> QuadOut {
    var out: QuadOut;
    let t = vec2<f32>(f32(vi & 1u), f32((vi >> 1u) & 1u));
    let x = mix(in.ndc_rect.x, in.ndc_rect.z, t.x);
    let y = mix(in.ndc_rect.w, in.ndc_rect.y, t.y);
    out.clip_position = vec4<f32>(x, y, 0.0, 1.0);
    out.uv = vec2<f32>(mix(in.uv_rect.x, in.uv_rect.z, t.x), mix(in.uv_rect.y, in.uv_rect.w, t.y));
    out.color = in.color;
    return out;
}

@fragment
fn fs_quad_color(in: QuadOut) -> @location(0) vec4<f32> {
    return in.color;
}

@fragment
fn fs_quad_tex(in: QuadOut) -> @location(0) vec4<f32> {
    return textureSample(u_tex, u_sampler, in.uv) * in.color;
}
"#;

/// Blanket trait for window handles (such as `winit::window::Window`) that can create and recreate a surface.
pub trait WindowTarget:
    wgpu::rwh::HasWindowHandle + wgpu::rwh::HasDisplayHandle + Send + Sync + 'static
{
}
impl<T: wgpu::rwh::HasWindowHandle + wgpu::rwh::HasDisplayHandle + Send + Sync + 'static>
    WindowTarget for T
{
}

struct SurfaceWindow(Arc<dyn WindowTarget>);

impl wgpu::rwh::HasWindowHandle for SurfaceWindow {
    fn window_handle(
        &self,
    ) -> std::result::Result<wgpu::rwh::WindowHandle<'_>, wgpu::rwh::HandleError> {
        self.0.window_handle()
    }
}

impl wgpu::rwh::HasDisplayHandle for SurfaceWindow {
    fn display_handle(
        &self,
    ) -> std::result::Result<wgpu::rwh::DisplayHandle<'_>, wgpu::rwh::HandleError> {
        self.0.display_handle()
    }
}

/// Where `Painter` draws: a window surface or an off-screen RGBA8 texture.
pub enum Target {
    Window {
        window: Arc<dyn WindowTarget>,
        width: u32,
        height: u32,
    },
    Offscreen {
        width: u32,
        height: u32,
    },
}

/// Rectangle in physical pixels from the top-left of the target.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

/// An overlay element drawn in physical pixels over or around the stage.
#[derive(Clone, Debug)]
pub enum OverlayItem {
    /// Solid premultiplied RGBA rectangle.
    Quad { rect: Rect, color: [f32; 4] },
    /// Premultiplied RGBA8 texture, cached by `id` and re-uploaded only when `version` changes.
    Image {
        rect: Rect,
        id: u64,
        version: u64,
        width: u32,
        height: u32,
        rgba: Option<Arc<[u8]>>,
        tint: [f32; 4],
    },
}

/// Everything drawn outside or on top of the stage (toolbar, buttons, monitors, prompts).
#[derive(Clone, Debug, Default)]
pub struct Overlay {
    /// Premultiplied RGBA background outside the stage.
    pub background: [f32; 4],
    /// Where to draw the stage; `None` fits it centered inside the target keeping its aspect ratio.
    pub stage: Option<Rect>,
    /// Drawn in order after the stage and speech bubbles.
    pub items: Vec<OverlayItem>,
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct SpriteInstance {
    m0145: [f32; 4],
    m12_13_skin: [f32; 4],
    fx_a: [f32; 4],
    fx_b: [f32; 3],
    effect_bits: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Pod, Zeroable)]
struct QuadInstance {
    ndc_rect: [f32; 4],
    uv_rect: [f32; 4],
    color: [f32; 4],
}

/// Growable GPU buffer reused across frames with zero allocations in steady state.
struct GpuBuffer {
    label: &'static str,
    usage: wgpu::BufferUsages,
    buffer: wgpu::Buffer,
    capacity: u64,
}

impl GpuBuffer {
    fn new(
        device: &wgpu::Device,
        label: &'static str,
        usage: wgpu::BufferUsages,
        initial: u64,
    ) -> Self {
        let capacity = initial.max(256).next_multiple_of(256);
        let buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size: capacity,
            usage: usage | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        GpuBuffer {
            label,
            usage,
            buffer,
            capacity,
        }
    }

    fn write(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let needed = bytes.len() as u64;
        if needed > self.capacity {
            let capacity = needed.max(self.capacity * 2).next_multiple_of(256);
            self.buffer = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(self.label),
                size: capacity,
                usage: self.usage | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            });
            self.capacity = capacity;
        }
        queue.write_buffer(&self.buffer, 0, bytes);
    }
}

struct PenTarget {
    _texture: wgpu::Texture,
    view: wgpu::TextureView,
    bg_nearest: wgpu::BindGroup,
    bg_linear: wgpu::BindGroup,
    width: u32,
    height: u32,
}

struct OverlayTex {
    _texture: wgpu::Texture,
    bind_group: wgpu::BindGroup,
    version: u64,
    width: u32,
    height: u32,
    last_used: u64,
}

struct SpriteBatch {
    key: (u32, u64),
    nearest: bool,
    instances: Range<u32>,
}

enum OverlayDraw {
    Quads(Range<u32>),
    Image { id: u64, instance: u32 },
}

enum Output {
    Window {
        window: Arc<dyn WindowTarget>,
        surface: wgpu::Surface<'static>,
        config: wgpu::SurfaceConfiguration,
    },
    Offscreen {
        texture: wgpu::Texture,
        view: wgpu::TextureView,
        readback: Option<(wgpu::Buffer, u32, u32)>,
    },
}

struct GpuState {
    instance: wgpu::Instance,
    adapter: wgpu::Adapter,
    adapter_info: wgpu::AdapterInfo,
    device: wgpu::Device,
    queue: wgpu::Queue,
    device_lost: Arc<AtomicBool>,
    output: Output,
    surface_format: wgpu::TextureFormat,
    uniform_layout: wgpu::BindGroupLayout,
    texture_layout: wgpu::BindGroupLayout,
    sampler_nearest: wgpu::Sampler,
    sampler_linear: wgpu::Sampler,
    line_pipeline: wgpu::RenderPipeline,
    stamp_pipeline: wgpu::RenderPipeline,
    sprite_pipeline: wgpu::RenderPipeline,
    quad_color_pipeline: wgpu::RenderPipeline,
    quad_tex_pipeline: wgpu::RenderPipeline,
    copy_pipeline: wgpu::RenderPipeline,
    pen_uniform_buf: wgpu::Buffer,
    pen_uniform_bg: wgpu::BindGroup,
    stage_uniform_buf: wgpu::Buffer,
    stage_uniform_bg: wgpu::BindGroup,
    line_buf: GpuBuffer,
    stamp_buf: GpuBuffer,
    sprite_buf: GpuBuffer,
    quad_buf: GpuBuffer,
    copy_quad_buf: wgpu::Buffer,
    pen: Option<PenTarget>,
}

pub struct Painter {
    gpu: GpuState,
    width: u32,
    height: u32,
    stage: [f32; 2],
    high_quality_pen: bool,
    pen_empty: bool,
    pen_needs_clear: bool,
    first_frame: bool,
    frame: u64,
    costumes: CostumeStore,
    bubbles: BubbleCache,
    overlay_textures: HashMap<u64, OverlayTex>,
    // Reused scratch vectors for zero per-frame allocations in steady state.
    wanted_sync: Vec<(u32, f64)>,
    stamp_instances: Vec<SpriteInstance>,
    stamp_batches: Vec<SpriteBatch>,
    stamp_run_ranges: Vec<Range<usize>>,
    sprite_instances: Vec<SpriteInstance>,
    backdrop_batches: Vec<SpriteBatch>,
    sprite_batches: Vec<SpriteBatch>,
    quad_instances: Vec<QuadInstance>,
    bubble_bgs: Vec<wgpu::BindGroup>,
    bubble_draws: Vec<(usize, u32)>,
    overlay_draws: Vec<OverlayDraw>,
    look_bounds: Vec<Bounds>,
}

impl Painter {
    /// Creates a GPU painter for a window surface or an off-screen RGBA8 texture.
    pub fn new(target: Target) -> Result<Self> {
        let (width, height, high_quality_pen, window) = match target {
            Target::Window {
                window,
                width,
                height,
            } => (width.max(1), height.max(1), true, Some(window)),
            Target::Offscreen { width, height } => (width.max(1), height.max(1), false, None),
        };
        let gpu = create_gpu(window, width, height)?;
        Ok(Painter {
            gpu,
            width,
            height,
            stage: [480.0, 360.0],
            high_quality_pen,
            pen_empty: true,
            pen_needs_clear: true,
            first_frame: true,
            frame: 1,
            costumes: CostumeStore::new(),
            bubbles: BubbleCache::new(),
            overlay_textures: HashMap::new(),
            wanted_sync: Vec::new(),
            stamp_instances: Vec::new(),
            stamp_batches: Vec::new(),
            stamp_run_ranges: Vec::new(),
            sprite_instances: Vec::new(),
            backdrop_batches: Vec::new(),
            sprite_batches: Vec::new(),
            quad_instances: Vec::new(),
            bubble_bgs: Vec::new(),
            bubble_draws: Vec::new(),
            overlay_draws: Vec::new(),
            look_bounds: Vec::new(),
        })
    }

    /// Registers a callback invoked from the costume decoder thread when a picture finishes loading.
    pub fn set_on_costume_ready(&mut self, cb: Arc<dyn Fn() + Send + Sync>) {
        self.costumes.set_on_ready(cb);
    }

    /// Enables screen-resolution pen rendering (sharp on Retina) or stage-size pen rendering.
    pub fn set_high_quality_pen(&mut self, on: bool) {
        self.high_quality_pen = on;
    }

    pub fn adapter_info(&self) -> &wgpu::AdapterInfo {
        &self.gpu.adapter_info
    }

    pub fn is_offscreen(&self) -> bool {
        matches!(self.gpu.output, Output::Offscreen { .. })
    }

    /// Installs a new project's costumes, dropping old GPU textures and resetting the pen layer.
    pub fn costumes(&mut self, catalog: CostumeCatalog) {
        self.costumes.set_catalog(catalog);
        self.bubbles.reset();
        self.first_frame = true;
        self.pen_empty = true;
        self.pen_needs_clear = true;
    }

    /// Uploads any costumes decoded off-thread since the last paint. Returns `true` if any arrived.
    pub fn poll_costumes(&mut self) -> bool {
        self.costumes.drain_ready(
            &self.gpu.device,
            &self.gpu.queue,
            &self.gpu.texture_layout,
            &self.gpu.sampler_nearest,
            &self.gpu.sampler_linear,
            self.frame,
        )
    }

    /// Updates the target size in physical pixels. Zero dimensions (minimized window) are ignored.
    pub fn resize(&mut self, width: u32, height: u32) {
        if width == 0 || height == 0 || (width == self.width && height == self.height) {
            return;
        }
        self.width = width;
        self.height = height;
        match &mut self.gpu.output {
            Output::Window {
                surface, config, ..
            } => {
                config.width = width;
                config.height = height;
                surface.configure(&self.gpu.device, config);
            }
            Output::Offscreen {
                texture,
                view,
                readback,
            } => {
                let (tex, v) = create_offscreen_texture(&self.gpu.device, width, height);
                *texture = tex;
                *view = v;
                *readback = None;
            }
        }
    }

    /// Computes where the stage lies inside the target in physical pixels.
    pub fn stage_rect(&self, stage: [f32; 2], overlay: &Overlay) -> Rect {
        if let Some(rect) = overlay.stage {
            return Rect {
                x: rect.x.clamp(0.0, self.width as f32),
                y: rect.y.clamp(0.0, self.height as f32),
                w: rect.w.max(1.0).min(self.width as f32),
                h: rect.h.max(1.0).min(self.height as f32),
            };
        }
        let (tw, th) = (self.width as f32, self.height as f32);
        let scale = (tw / stage[0].max(1.0)).min(th / stage[1].max(1.0));
        let w = (stage[0] * scale).round().clamp(1.0, tw);
        let h = (stage[1] * scale).round().clamp(1.0, th);
        Rect {
            x: ((tw - w) * 0.5).floor(),
            y: ((th - h) * 0.5).floor(),
            w,
            h,
        }
    }

    /// Paints `picture` and `overlay` to the window surface or off-screen texture.
    pub fn paint(&mut self, picture: &Picture, overlay: &Overlay) -> Result<()> {
        if self.gpu.device_lost.load(Relaxed) {
            self.recover_device()?;
        }
        if let Some(catalog) = &picture.costumes {
            self.costumes(catalog.clone());
        }
        self.poll_costumes();

        let stage = [picture.stage[0].max(1.0), picture.stage[1].max(1.0)];
        if stage != self.stage {
            self.stage = stage;
            self.pen_empty = true;
            self.pen_needs_clear = true;
        }
        let stage_rect = self.stage_rect(stage, overlay);
        let stage_ratio = (stage_rect.w / stage[0])
            .max(stage_rect.h / stage[1])
            .max(1.0);

        let max_dim = self.gpu.device.limits().max_texture_dimension_2d as f32;
        let pen_q = if self.high_quality_pen {
            stage_ratio
                .min(max_dim / stage[0])
                .min(max_dim / stage[1])
                .max(1.0)
        } else {
            1.0
        };
        let pen_w = (stage[0] * pen_q).round().clamp(1.0, max_dim) as u32;
        let pen_h = (stage[1] * pen_q).round().clamp(1.0, max_dim) as u32;

        // Wait synchronously for stamp costumes (stamps are permanent on the pen layer) and for all costumes
        // on the first frame or off-screen renders.
        self.wanted_sync.clear();
        if let Some(catalog) = self.costumes.catalog() {
            for stamp in &picture.pen.stamps {
                if stamp[12] >= 99.81 {
                    continue;
                }
                let id = stamp[0].round() as u32;
                if let Some(scale) = catalog.scale_for(id, (stamp[4].abs() as f64) * pen_q as f64) {
                    self.wanted_sync.push((id, scale));
                }
            }
            if self.first_frame || self.is_offscreen() {
                for look in &picture.looks {
                    if look.effects[6] >= 99.81 {
                        continue;
                    }
                    if let Some(scale) = catalog
                        .scale_for(look.costume, (look.size.abs() as f64) * stage_ratio as f64)
                    {
                        self.wanted_sync.push((look.costume, scale));
                    }
                }
            }
        }
        if !self.wanted_sync.is_empty() {
            self.wanted_sync.sort_by(|a, b| {
                a.0.cmp(&b.0)
                    .then_with(|| a.1.to_bits().cmp(&b.1.to_bits()))
            });
            self.wanted_sync
                .dedup_by(|a, b| a.0 == b.0 && a.1.to_bits() == b.1.to_bits());
            let wanted = std::mem::take(&mut self.wanted_sync);
            self.costumes.ensure_sync(
                &wanted,
                &self.gpu.device,
                &self.gpu.queue,
                &self.gpu.texture_layout,
                &self.gpu.sampler_nearest,
                &self.gpu.sampler_linear,
                self.frame,
            );
            self.wanted_sync = wanted;
        }
        self.first_frame = false;

        let mut encoder = self
            .gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("frame"),
            });

        // Create or resize the persistent pen texture, copying its contents when the window resizes.
        let pen_resized = self
            .gpu
            .pen
            .as_ref()
            .is_none_or(|p| p.width != pen_w || p.height != pen_h);
        if pen_resized {
            let new_pen = create_pen_target(
                &self.gpu.device,
                &self.gpu.texture_layout,
                &self.gpu.sampler_nearest,
                &self.gpu.sampler_linear,
                pen_w,
                pen_h,
            );
            let old_pen = self.gpu.pen.replace(new_pen);
            if let Some(old_pen) = old_pen
                && !self.pen_empty
                && !picture.pen.wiped
            {
                let dst = self.gpu.pen.as_ref().unwrap();
                let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("pen-resize-copy"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: &dst.view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                pass.set_pipeline(&self.gpu.copy_pipeline);
                pass.set_bind_group(0, &old_pen.bg_linear, &[]);
                pass.set_vertex_buffer(0, self.gpu.copy_quad_buf.slice(..));
                pass.draw(0..4, 0..1);
                self.pen_needs_clear = false;
            } else {
                self.pen_needs_clear = true;
            }
        }

        // Write stage uniforms (used by sprites and stamps) once for this frame.
        let stage_uniform = [stage[0], stage[1], 1.0f32, 0.0f32];
        self.gpu.queue.write_buffer(
            &self.gpu.stage_uniform_buf,
            0,
            bytemuck::bytes_of(&stage_uniform),
        );

        // Execute pen commands (lines and stamps interleaved in run order).
        let run_pen = picture.pen.wiped
            || !picture.pen.runs.is_empty()
            || (self.pen_needs_clear && !self.pen_empty);
        if run_pen {
            let pen_uniform = [stage[0] * pen_q, stage[1] * pen_q, pen_q, 0.0f32];
            self.gpu.queue.write_buffer(
                &self.gpu.pen_uniform_buf,
                0,
                bytemuck::bytes_of(&pen_uniform),
            );
            if !picture.pen.lines.is_empty() {
                self.gpu.line_buf.write(
                    &self.gpu.device,
                    &self.gpu.queue,
                    bytemuck::cast_slice(&picture.pen.lines),
                );
            }
            self.prepare_stamps(
                &picture.pen.stamps,
                &picture.pen.runs,
                pen_q,
                picture.high_quality,
            );
            if !self.stamp_instances.is_empty() {
                self.gpu.stamp_buf.write(
                    &self.gpu.device,
                    &self.gpu.queue,
                    bytemuck::cast_slice(&self.stamp_instances),
                );
            }

            let clear_pen = picture.pen.wiped || self.pen_needs_clear;
            let pen_view = &self.gpu.pen.as_ref().unwrap().view;
            {
                let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("pen"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: pen_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: if clear_pen {
                                wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT)
                            } else {
                                wgpu::LoadOp::Load
                            },
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                let (mut line_cursor, mut stamp_run_idx) = (0u32, 0usize);
                for run in &picture.pen.runs {
                    if run.count == 0 {
                        continue;
                    }
                    if !run.stamps {
                        let end = (line_cursor + run.count).min(picture.pen.lines.len() as u32);
                        if end > line_cursor {
                            pass.set_pipeline(&self.gpu.line_pipeline);
                            pass.set_bind_group(0, &self.gpu.pen_uniform_bg, &[]);
                            pass.set_vertex_buffer(0, self.gpu.line_buf.buffer.slice(..));
                            pass.draw(0..4, line_cursor..end);
                        }
                        line_cursor = end;
                    } else {
                        let range = self.stamp_run_ranges[stamp_run_idx].clone();
                        stamp_run_idx += 1;
                        if !range.is_empty() {
                            pass.set_pipeline(&self.gpu.stamp_pipeline);
                            pass.set_bind_group(0, &self.gpu.stage_uniform_bg, &[]);
                            pass.set_vertex_buffer(0, self.gpu.stamp_buf.buffer.slice(..));
                            for batch in &self.stamp_batches[range] {
                                if let Some(tex) = self.costumes.get(batch.key) {
                                    pass.set_bind_group(1, tex.bind_group(batch.nearest), &[]);
                                    pass.draw(0..4, batch.instances.clone());
                                }
                            }
                        }
                    }
                }
            }
            self.pen_needs_clear = false;
            if picture.pen.wiped {
                self.pen_empty = picture.pen.runs.is_empty();
            } else if !picture.pen.runs.is_empty() {
                self.pen_empty = false;
            }
        }

        // Acquire the swapchain texture (for windows) or off-screen texture view.
        let mut acquired_surface: Option<(wgpu::SurfaceTexture, bool)> = None;
        let mut acquired_view: Option<wgpu::TextureView> = None;
        if let Output::Window { .. } = &self.gpu.output {
            match self.acquire_surface_texture()? {
                Some((tex, suboptimal)) => {
                    acquired_view = Some(
                        tex.texture
                            .create_view(&wgpu::TextureViewDescriptor::default()),
                    );
                    acquired_surface = Some((tex, suboptimal));
                }
                None => {
                    // Timeout or occluded: submit any pen layer work so it is not lost, then skip present.
                    self.gpu.queue.submit([encoder.finish()]);
                    self.finish_frame();
                    return Ok(());
                }
            }
        }

        // Prepare stage sprites, speech bubbles, and overlay quads/textures.
        self.prepare_sprites(&picture.looks, stage_ratio, picture.high_quality);
        if !self.sprite_instances.is_empty() {
            self.gpu.sprite_buf.write(
                &self.gpu.device,
                &self.gpu.queue,
                bytemuck::cast_slice(&self.sprite_instances),
            );
        }

        self.quad_instances.clear();
        self.bubble_draws.clear();
        self.overlay_draws.clear();

        let full_stage = stage_rect.x == 0.0
            && stage_rect.y == 0.0
            && (stage_rect.w - self.width as f32).abs() < 0.5
            && (stage_rect.h - self.height as f32).abs() < 0.5;
        let stage_bg_quad = if !full_stage {
            let idx = self.quad_instances.len() as u32;
            self.quad_instances.push(QuadInstance {
                ndc_rect: [-1.0, -1.0, 1.0, 1.0],
                uv_rect: [0.0, 0.0, 1.0, 1.0],
                color: [1.0, 1.0, 1.0, 1.0],
            });
            Some(idx)
        } else {
            None
        };

        let pen_blit_quad = if !self.pen_empty {
            let idx = self.quad_instances.len() as u32;
            self.quad_instances.push(QuadInstance {
                ndc_rect: [-1.0, -1.0, 1.0, 1.0],
                uv_rect: [0.0, 0.0, 1.0, 1.0],
                color: [1.0, 1.0, 1.0, 1.0],
            });
            Some(idx)
        } else {
            None
        };

        // Speech bubbles in stage coordinates.
        self.bubble_bgs.clear();
        if !picture.bubbles.is_empty() {
            let fonts = self.costumes.catalog().map(|c| c.fonts());
            for bubble in &picture.bubbles {
                if bubble.text.is_empty() {
                    continue;
                }
                let bounds = self
                    .look_bounds
                    .get(bubble.look as usize)
                    .copied()
                    .unwrap_or_default();
                if let Some((placed, bg)) = self.bubbles.prepare(
                    fonts,
                    &bubble.text,
                    bubble.think,
                    bounds,
                    stage[0],
                    stage[1],
                    stage_ratio,
                    self.frame,
                    &self.gpu.device,
                    &self.gpu.queue,
                    &self.gpu.texture_layout,
                    &self.gpu.sampler_linear,
                ) {
                    let left = placed.x * 2.0 / stage[0];
                    let right = (placed.x + placed.width) * 2.0 / stage[0];
                    let top = placed.y * 2.0 / stage[1];
                    let bottom = (placed.y - placed.height) * 2.0 / stage[1];
                    let q_idx = self.quad_instances.len() as u32;
                    self.quad_instances.push(QuadInstance {
                        ndc_rect: [left, bottom, right, top],
                        uv_rect: [0.0, 0.0, 1.0, 1.0],
                        color: [1.0, 1.0, 1.0, 1.0],
                    });
                    self.bubble_draws.push((self.bubble_bgs.len(), q_idx));
                    self.bubble_bgs.push(bg.clone());
                }
            }
        }

        // Overlay quads & cached images in physical target pixels.
        let (tw, th) = (self.width as f32, self.height as f32);
        for item in &overlay.items {
            match item {
                OverlayItem::Quad { rect, color } => {
                    let idx = self.quad_instances.len() as u32;
                    self.quad_instances.push(QuadInstance {
                        ndc_rect: rect_to_ndc(*rect, tw, th),
                        uv_rect: [0.0, 0.0, 1.0, 1.0],
                        color: *color,
                    });
                    if let Some(OverlayDraw::Quads(range)) = self.overlay_draws.last_mut()
                        && range.end == idx
                    {
                        range.end = idx + 1;
                    } else {
                        self.overlay_draws.push(OverlayDraw::Quads(idx..idx + 1));
                    }
                }
                OverlayItem::Image {
                    rect,
                    id,
                    version,
                    width,
                    height,
                    rgba,
                    tint,
                } => {
                    if self.ensure_overlay_texture(*id, *version, *width, *height, rgba.as_deref())
                    {
                        let idx = self.quad_instances.len() as u32;
                        self.quad_instances.push(QuadInstance {
                            ndc_rect: rect_to_ndc(*rect, tw, th),
                            uv_rect: [0.0, 0.0, 1.0, 1.0],
                            color: *tint,
                        });
                        self.overlay_draws.push(OverlayDraw::Image {
                            id: *id,
                            instance: idx,
                        });
                    }
                }
            }
        }
        if !self.quad_instances.is_empty() {
            self.gpu.quad_buf.write(
                &self.gpu.device,
                &self.gpu.queue,
                bytemuck::cast_slice(&self.quad_instances),
            );
        }

        let target_view: &wgpu::TextureView = match &acquired_view {
            Some(view) => view,
            None => match &self.gpu.output {
                Output::Offscreen { view, .. } => view,
                Output::Window { .. } => unreachable!(),
            },
        };
        let clear_color = if full_stage {
            wgpu::Color::WHITE
        } else {
            let bg = overlay.background;
            wgpu::Color {
                r: bg[0] as f64,
                g: bg[1] as f64,
                b: bg[2] as f64,
                a: bg[3] as f64,
            }
        };

        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("stage"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(clear_color),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });

            // Stage viewport & scissor.
            pass.set_viewport(
                stage_rect.x,
                stage_rect.y,
                stage_rect.w,
                stage_rect.h,
                0.0,
                1.0,
            );
            let sx = (stage_rect.x.floor().max(0.0) as u32).min(self.width);
            let sy = (stage_rect.y.floor().max(0.0) as u32).min(self.height);
            let sw = (stage_rect.w.ceil().max(1.0) as u32).min(self.width.saturating_sub(sx));
            let sh = (stage_rect.h.ceil().max(1.0) as u32).min(self.height.saturating_sub(sy));
            if sw > 0 && sh > 0 {
                pass.set_scissor_rect(sx, sy, sw, sh);

                // Opaque white stage background when letterboxed.
                if let Some(q_idx) = stage_bg_quad {
                    pass.set_pipeline(&self.gpu.quad_color_pipeline);
                    pass.set_vertex_buffer(0, self.gpu.quad_buf.buffer.slice(..));
                    pass.draw(0..4, q_idx..q_idx + 1);
                }

                // 1. Stage backdrop (`looks[0]`).
                if !self.backdrop_batches.is_empty() {
                    pass.set_pipeline(&self.gpu.sprite_pipeline);
                    pass.set_bind_group(0, &self.gpu.stage_uniform_bg, &[]);
                    pass.set_vertex_buffer(0, self.gpu.sprite_buf.buffer.slice(..));
                    for batch in &self.backdrop_batches {
                        if let Some(tex) = self.costumes.get(batch.key) {
                            pass.set_bind_group(1, tex.bind_group(batch.nearest), &[]);
                            pass.draw(0..4, batch.instances.clone());
                        }
                    }
                }

                // 2. Pen layer (above the stage backdrop, behind sprites).
                if let (Some(q_idx), Some(pen)) = (pen_blit_quad, &self.gpu.pen) {
                    pass.set_pipeline(&self.gpu.quad_tex_pipeline);
                    let same_size = pen.width == stage_rect.w.round() as u32
                        && pen.height == stage_rect.h.round() as u32;
                    pass.set_bind_group(
                        0,
                        if same_size {
                            &pen.bg_nearest
                        } else {
                            &pen.bg_linear
                        },
                        &[],
                    );
                    pass.set_vertex_buffer(0, self.gpu.quad_buf.buffer.slice(..));
                    pass.draw(0..4, q_idx..q_idx + 1);
                }

                // 3. Sprites (`looks[1..]`), back to front.
                if !self.sprite_batches.is_empty() {
                    pass.set_pipeline(&self.gpu.sprite_pipeline);
                    pass.set_bind_group(0, &self.gpu.stage_uniform_bg, &[]);
                    pass.set_vertex_buffer(0, self.gpu.sprite_buf.buffer.slice(..));
                    for batch in &self.sprite_batches {
                        if let Some(tex) = self.costumes.get(batch.key) {
                            pass.set_bind_group(1, tex.bind_group(batch.nearest), &[]);
                            pass.draw(0..4, batch.instances.clone());
                        }
                    }
                }

                // 4. Speech bubbles.
                if !self.bubble_draws.is_empty() {
                    pass.set_pipeline(&self.gpu.quad_tex_pipeline);
                    pass.set_vertex_buffer(0, self.gpu.quad_buf.buffer.slice(..));
                    for &(bg_idx, q_idx) in &self.bubble_draws {
                        pass.set_bind_group(0, &self.bubble_bgs[bg_idx], &[]);
                        pass.draw(0..4, q_idx..q_idx + 1);
                    }
                }
            }

            // 5. Overlay across the whole target.
            if !self.overlay_draws.is_empty() {
                pass.set_viewport(0.0, 0.0, tw, th, 0.0, 1.0);
                pass.set_scissor_rect(0, 0, self.width, self.height);
                pass.set_vertex_buffer(0, self.gpu.quad_buf.buffer.slice(..));
                for draw in &self.overlay_draws {
                    match draw {
                        OverlayDraw::Quads(range) => {
                            pass.set_pipeline(&self.gpu.quad_color_pipeline);
                            pass.draw(0..4, range.clone());
                        }
                        OverlayDraw::Image { id, instance } => {
                            if let Some(tex) = self.overlay_textures.get(id) {
                                pass.set_pipeline(&self.gpu.quad_tex_pipeline);
                                pass.set_bind_group(0, &tex.bind_group, &[]);
                                pass.draw(0..4, *instance..*instance + 1);
                            }
                        }
                    }
                }
            }
        }

        self.gpu.queue.submit([encoder.finish()]);
        drop(acquired_view);
        if let Some((surface_tex, suboptimal)) = acquired_surface {
            self.gpu.queue.present(surface_tex);
            if suboptimal
                && let Output::Window {
                    surface, config, ..
                } = &self.gpu.output
            {
                surface.configure(&self.gpu.device, config);
            }
        }
        self.finish_frame();
        Ok(())
    }

    fn finish_frame(&mut self) {
        let frame = self.frame;
        self.frame = self.frame.wrapping_add(1);
        self.costumes.evict(frame);
        // Drop overlay textures unused for a long time.
        if self.overlay_textures.len() > 128 {
            self.overlay_textures
                .retain(|_, tex| frame.saturating_sub(tex.last_used) < 300);
        }
    }

    /// Reads back the last off-screen frame as tightly packed RGBA8 pixels (top row first).
    pub fn read_pixels(&mut self) -> Result<(u32, u32, Vec<u8>)> {
        let (width, height) = (self.width, self.height);
        let unpadded = width * 4;
        let align = wgpu::COPY_BYTES_PER_ROW_ALIGNMENT;
        let padded = unpadded.div_ceil(align) * align;
        let size = u64::from(padded) * u64::from(height);

        let Output::Offscreen {
            texture, readback, ..
        } = &mut self.gpu.output
        else {
            anyhow::bail!("read_pixels is only supported on an off-screen painter");
        };
        let needs_buf = readback
            .as_ref()
            .is_none_or(|(_, w, h)| *w != width || *h != height);
        if needs_buf {
            let buffer = self.gpu.device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("offscreen-readback"),
                size,
                usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
                mapped_at_creation: false,
            });
            *readback = Some((buffer, width, height));
        }
        let buffer = &readback.as_ref().unwrap().0;
        let mut encoder = self
            .gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("readback"),
            });
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        self.gpu.queue.submit([encoder.finish()]);

        let slice = buffer.slice(..);
        let (tx, rx) = std::sync::mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        self.gpu
            .device
            .poll(wgpu::PollType::wait_indefinitely())
            .map_err(|e| anyhow!("device poll: {e}"))?;
        rx.recv()
            .context("readback channel closed")?
            .map_err(|e| anyhow!("map_async: {e}"))?;
        let data = slice
            .get_mapped_range()
            .map_err(|e| anyhow!("mapped range: {e}"))?;
        let mut out = Vec::with_capacity((unpadded * height) as usize);
        for row in 0..height {
            let start = (row * padded) as usize;
            out.extend_from_slice(&data[start..start + unpadded as usize]);
        }
        drop(data);
        buffer.unmap();
        Ok((width, height, out))
    }

    fn prepare_stamps(
        &mut self,
        stamps: &[Stamp],
        runs: &[crate::picture::Run],
        pen_q: f32,
        exact: bool,
    ) {
        self.stamp_instances.clear();
        self.stamp_batches.clear();
        self.stamp_run_ranges.clear();
        if stamps.is_empty() {
            return;
        }
        let mut cursor = 0usize;
        for run in runs {
            if !run.stamps || run.count == 0 {
                continue;
            }
            let batch_start = self.stamp_batches.len();
            let end = (cursor + run.count as usize).min(stamps.len());
            for stamp in &stamps[cursor..end] {
                if stamp[12] >= 99.81 {
                    continue;
                }
                let id = stamp[0].round() as u32;
                let style = stamp[5] as i32;
                let raw_dir = stamp[3] as f64;
                let direction = if style == 0 { raw_dir } else { 90.0 };
                let size = stamp[4] as f64;
                let sx = if style == 1 && raw_dir < 0.0 {
                    -size
                } else {
                    size
                };
                let effects = std::array::from_fn(|k| stamp[6 + k] as f64);
                let Some((c_size, c_center, scale, nearest)) =
                    self.costume_params(id, size.abs() * pen_q as f64, direction, &effects)
                else {
                    continue;
                };
                let Some(key) = self.costumes.resolve(id, scale, self.frame) else {
                    continue;
                };
                let pose = Pose {
                    direction,
                    scale: [sx, size],
                    size: c_size,
                    center: c_center,
                };
                let affine = Affine::new(stamp[1] as f64, stamp[2] as f64, &pose, exact);
                if !affine.is_finite() {
                    continue;
                }
                let (fx, mask) = convert_effects(&effects);
                let idx = self.stamp_instances.len() as u32;
                self.stamp_instances
                    .push(make_sprite_instance(&affine, c_size, &fx, mask));
                push_batch(&mut self.stamp_batches, key, nearest, idx);
            }
            self.stamp_run_ranges
                .push(batch_start..self.stamp_batches.len());
            cursor = end;
        }
    }

    fn prepare_sprites(&mut self, looks: &[Look], stage_ratio: f32, exact: bool) {
        self.sprite_instances.clear();
        self.backdrop_batches.clear();
        self.sprite_batches.clear();
        self.look_bounds.clear();
        for (i, look) in looks.iter().enumerate() {
            let effects = look.effects.map(|v| v as f64);
            let sx = if look.mirrored {
                -(look.size as f64)
            } else {
                look.size as f64
            };
            let sy = look.size as f64;
            let direction = look.direction as f64;
            let metrics = self
                .costumes
                .catalog()
                .and_then(|c| c.metrics(look.costume));
            let (c_size, c_center) = match metrics {
                Some(m) => m,
                None => {
                    self.look_bounds.push(Bounds {
                        left: look.x as f64,
                        right: look.x as f64,
                        top: look.y as f64,
                        bottom: look.y as f64,
                    });
                    continue;
                }
            };
            let pose = Pose {
                direction,
                scale: [sx, sy],
                size: c_size,
                center: c_center,
            };
            let affine = Affine::new(look.x as f64, look.y as f64, &pose, exact);
            self.look_bounds.push(affine.aabb());
            if !affine.is_finite() || look.effects[6] >= 99.81 {
                continue;
            }
            let Some((_, _, scale, nearest)) = self.costume_params(
                look.costume,
                sy.abs() * stage_ratio as f64,
                direction,
                &effects,
            ) else {
                continue;
            };
            let Some(key) = self.costumes.resolve(look.costume, scale, self.frame) else {
                continue;
            };
            let (fx, mask) = convert_effects(&effects);
            let idx = self.sprite_instances.len() as u32;
            self.sprite_instances
                .push(make_sprite_instance(&affine, c_size, &fx, mask));
            let batches = if i == 0 {
                &mut self.backdrop_batches
            } else {
                &mut self.sprite_batches
            };
            push_batch(batches, key, nearest, idx);
        }
    }

    fn costume_params(
        &self,
        id: u32,
        display_size: f64,
        direction: f64,
        effects: &[f64; 7],
    ) -> Option<([f64; 2], [f64; 2], f64, bool)> {
        let catalog = self.costumes.catalog()?;
        let (size, center) = catalog.metrics(id)?;
        let scale = catalog.scale_for(id, display_size)?;
        let (_, mask) = convert_effects(effects);
        let nearest = catalog.use_nearest(id, display_size, direction, mask);
        Some((size, center, scale, nearest))
    }

    fn ensure_overlay_texture(
        &mut self,
        id: u64,
        version: u64,
        width: u32,
        height: u32,
        rgba: Option<&[u8]>,
    ) -> bool {
        if width == 0 || height == 0 {
            return false;
        }
        if let Some(entry) = self.overlay_textures.get_mut(&id)
            && entry.version == version
            && entry.width == width
            && entry.height == height
        {
            entry.last_used = self.frame;
            return true;
        }
        let Some(rgba) = rgba else { return false };
        if rgba.len() < (width as usize * height as usize * 4) {
            return false;
        }
        let texture = self.gpu.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("overlay-image"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        self.gpu.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &rgba[..width as usize * height as usize * 4],
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(width * 4),
                rows_per_image: Some(height),
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let bind_group = self
            .gpu
            .device
            .create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("overlay-image-bg"),
                layout: &self.gpu.texture_layout,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::TextureView(&view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::Sampler(&self.gpu.sampler_linear),
                    },
                ],
            });
        self.overlay_textures.insert(
            id,
            OverlayTex {
                _texture: texture,
                bind_group,
                version,
                width,
                height,
                last_used: self.frame,
            },
        );
        true
    }

    fn acquire_surface_texture(&mut self) -> Result<Option<(wgpu::SurfaceTexture, bool)>> {
        for attempt in 0..2 {
            let current = match &self.gpu.output {
                Output::Window { surface, .. } => surface.get_current_texture(),
                Output::Offscreen { .. } => return Ok(None),
            };
            match current {
                wgpu::CurrentSurfaceTexture::Success(tex) => return Ok(Some((tex, false))),
                wgpu::CurrentSurfaceTexture::Suboptimal(tex) => return Ok(Some((tex, true))),
                wgpu::CurrentSurfaceTexture::Timeout | wgpu::CurrentSurfaceTexture::Occluded => {
                    return Ok(None);
                }
                wgpu::CurrentSurfaceTexture::Outdated => {
                    if let Output::Window {
                        surface, config, ..
                    } = &self.gpu.output
                    {
                        surface.configure(&self.gpu.device, config);
                    }
                }
                wgpu::CurrentSurfaceTexture::Lost => {
                    if self.gpu.device_lost.load(Relaxed) || attempt == 1 {
                        self.recover_device()?;
                    } else {
                        self.recover_surface()?;
                    }
                }
                wgpu::CurrentSurfaceTexture::Validation => {
                    self.recover_device()?;
                }
            }
        }
        Ok(None)
    }

    fn recover_surface(&mut self) -> Result<()> {
        let Output::Window {
            window,
            surface,
            config,
        } = &mut self.gpu.output
        else {
            return Ok(());
        };
        let new_surface = self
            .gpu
            .instance
            .create_surface(SurfaceWindow(window.clone()))
            .context("recreating surface")?;
        *config = surface_config(
            &new_surface,
            &self.gpu.adapter,
            self.width,
            self.height,
            self.gpu.surface_format,
        );
        new_surface.configure(&self.gpu.device, config);
        *surface = new_surface;
        Ok(())
    }

    fn recover_device(&mut self) -> Result<()> {
        let window = match &self.gpu.output {
            Output::Window { window, .. } => Some(window.clone()),
            Output::Offscreen { .. } => None,
        };
        self.costumes.clear_gpu();
        self.bubbles.clear_gpu();
        self.overlay_textures.clear();
        self.gpu = create_gpu(window, self.width, self.height)?;
        self.pen_empty = true;
        self.pen_needs_clear = true;
        self.first_frame = true;
        Ok(())
    }
}

fn make_sprite_instance(
    affine: &Affine,
    size: [f64; 2],
    fx: &[f64; 7],
    mask: u32,
) -> SpriteInstance {
    SpriteInstance {
        m0145: [
            affine.m0 as f32,
            affine.m1 as f32,
            affine.m4 as f32,
            affine.m5 as f32,
        ],
        m12_13_skin: [
            affine.m12 as f32,
            affine.m13 as f32,
            size[0] as f32,
            size[1] as f32,
        ],
        fx_a: [fx[0] as f32, fx[1] as f32, fx[2] as f32, fx[3] as f32],
        fx_b: [fx[4] as f32, fx[5] as f32, fx[6] as f32],
        effect_bits: mask,
    }
}

fn push_batch(batches: &mut Vec<SpriteBatch>, key: (u32, u64), nearest: bool, idx: u32) {
    if let Some(last) = batches.last_mut()
        && last.key == key
        && last.nearest == nearest
        && last.instances.end == idx
    {
        last.instances.end = idx + 1;
    } else {
        batches.push(SpriteBatch {
            key,
            nearest,
            instances: idx..idx + 1,
        });
    }
}

fn rect_to_ndc(rect: Rect, tw: f32, th: f32) -> [f32; 4] {
    let left = (rect.x / tw) * 2.0 - 1.0;
    let right = ((rect.x + rect.w) / tw) * 2.0 - 1.0;
    let top = 1.0 - (rect.y / th) * 2.0;
    let bottom = 1.0 - ((rect.y + rect.h) / th) * 2.0;
    [left, bottom, right, top]
}

fn create_gpu(window: Option<Arc<dyn WindowTarget>>, width: u32, height: u32) -> Result<GpuState> {
    let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
    let backends = wgpu::Backends::from_env().unwrap_or_else(wgpu::Backends::all);
    desc.backends = backends;
    let instance = wgpu::Instance::new(desc);

    let surface = window
        .as_ref()
        .map(|w| {
            instance
                .create_surface(SurfaceWindow(w.clone()))
                .context("creating window surface")
        })
        .transpose()?;

    let (adapter, device, queue) =
        request_adapter_and_device(&instance, backends, surface.as_ref())?;
    let adapter_info = adapter.get_info();
    let device_lost = Arc::new(AtomicBool::new(false));
    let lost_flag = device_lost.clone();
    device.set_device_lost_callback(move |_reason, _msg| {
        lost_flag.store(true, Relaxed);
    });

    let (output, surface_format) = match (window, surface) {
        (Some(window), Some(surface)) => {
            let caps = surface.get_capabilities(&adapter);
            let format = pick_surface_format(&caps.formats)?;
            let config = surface_config(&surface, &adapter, width, height, format);
            surface.configure(&device, &config);
            (
                Output::Window {
                    window,
                    surface,
                    config,
                },
                format,
            )
        }
        _ => {
            let (texture, view) = create_offscreen_texture(&device, width, height);
            (
                Output::Offscreen {
                    texture,
                    view,
                    readback: None,
                },
                wgpu::TextureFormat::Rgba8Unorm,
            )
        }
    };

    let uniform_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("stage-uniform-layout"),
        entries: &[wgpu::BindGroupLayoutEntry {
            binding: 0,
            visibility: wgpu::ShaderStages::VERTEX,
            ty: wgpu::BindingType::Buffer {
                ty: wgpu::BufferBindingType::Uniform,
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        }],
    });
    let texture_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("texture-layout"),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 1,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                count: None,
            },
        ],
    });

    let sampler = |label, filter| {
        device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some(label),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            address_mode_w: wgpu::AddressMode::ClampToEdge,
            mag_filter: filter,
            min_filter: filter,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        })
    };
    let sampler_nearest = sampler("nearest", wgpu::FilterMode::Nearest);
    let sampler_linear = sampler("linear", wgpu::FilterMode::Linear);

    let stage_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("stage-shaders"),
        source: wgpu::ShaderSource::Wgsl(STAGE_WGSL.into()),
    });
    let quad_shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("quad-shaders"),
        source: wgpu::ShaderSource::Wgsl(QUAD_WGSL.into()),
    });

    let line_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("line-pipeline-layout"),
        bind_group_layouts: &[Some(&uniform_layout)],
        immediate_size: 0,
    });
    let sprite_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("sprite-pipeline-layout"),
        bind_group_layouts: &[Some(&uniform_layout), Some(&texture_layout)],
        immediate_size: 0,
    });
    let quad_color_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("quad-color-layout"),
        bind_group_layouts: &[],
        immediate_size: 0,
    });
    let quad_tex_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("quad-tex-layout"),
        bind_group_layouts: &[Some(&texture_layout)],
        immediate_size: 0,
    });

    let strip_primitive = wgpu::PrimitiveState {
        topology: wgpu::PrimitiveTopology::TriangleStrip,
        strip_index_format: None,
        front_face: wgpu::FrontFace::Ccw,
        cull_mode: None,
        unclipped_depth: false,
        polygon_mode: wgpu::PolygonMode::Fill,
        conservative: false,
    };

    let line_attrs = [
        wgpu::VertexAttribute {
            format: wgpu::VertexFormat::Float32x4,
            offset: 0,
            shader_location: 0,
        },
        wgpu::VertexAttribute {
            format: wgpu::VertexFormat::Float32x2,
            offset: 16,
            shader_location: 1,
        },
        wgpu::VertexAttribute {
            format: wgpu::VertexFormat::Float32x4,
            offset: 24,
            shader_location: 2,
        },
    ];
    let line_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("pen-line"),
        layout: Some(&line_layout),
        vertex: wgpu::VertexState {
            module: &stage_shader,
            entry_point: Some("vs_line"),
            compilation_options: Default::default(),
            buffers: &[Some(wgpu::VertexBufferLayout {
                array_stride: std::mem::size_of::<Line>() as u64,
                step_mode: wgpu::VertexStepMode::Instance,
                attributes: &line_attrs,
            })],
        },
        primitive: strip_primitive,
        depth_stencil: None,
        multisample: wgpu::MultisampleState::default(),
        fragment: Some(wgpu::FragmentState {
            module: &stage_shader,
            entry_point: Some("fs_line"),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState {
                format: wgpu::TextureFormat::Rgba8Unorm,
                blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                write_mask: wgpu::ColorWrites::ALL,
            })],
        }),
        multiview_mask: None,
        cache: None,
    });

    let sprite_attrs = [
        wgpu::VertexAttribute {
            format: wgpu::VertexFormat::Float32x4,
            offset: 0,
            shader_location: 0,
        },
        wgpu::VertexAttribute {
            format: wgpu::VertexFormat::Float32x4,
            offset: 16,
            shader_location: 1,
        },
        wgpu::VertexAttribute {
            format: wgpu::VertexFormat::Float32x4,
            offset: 32,
            shader_location: 2,
        },
        wgpu::VertexAttribute {
            format: wgpu::VertexFormat::Float32x3,
            offset: 48,
            shader_location: 3,
        },
        wgpu::VertexAttribute {
            format: wgpu::VertexFormat::Uint32,
            offset: 60,
            shader_location: 4,
        },
    ];
    let make_sprite_pipeline = |label, format| {
        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(label),
            layout: Some(&sprite_layout),
            vertex: wgpu::VertexState {
                module: &stage_shader,
                entry_point: Some("vs_sprite"),
                compilation_options: Default::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<SpriteInstance>() as u64,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes: &sprite_attrs,
                })],
            },
            primitive: strip_primitive,
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &stage_shader,
                entry_point: Some("fs_sprite"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        })
    };
    let stamp_pipeline = make_sprite_pipeline("stamp", wgpu::TextureFormat::Rgba8Unorm);
    let sprite_pipeline = make_sprite_pipeline("sprite", surface_format);

    let quad_attrs = [
        wgpu::VertexAttribute {
            format: wgpu::VertexFormat::Float32x4,
            offset: 0,
            shader_location: 0,
        },
        wgpu::VertexAttribute {
            format: wgpu::VertexFormat::Float32x4,
            offset: 16,
            shader_location: 1,
        },
        wgpu::VertexAttribute {
            format: wgpu::VertexFormat::Float32x4,
            offset: 32,
            shader_location: 2,
        },
    ];
    let make_quad_pipeline = |label, layout, entry, format, blend| {
        device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(label),
            layout: Some(layout),
            vertex: wgpu::VertexState {
                module: &quad_shader,
                entry_point: Some("vs_quad"),
                compilation_options: Default::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<QuadInstance>() as u64,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes: &quad_attrs,
                })],
            },
            primitive: strip_primitive,
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &quad_shader,
                entry_point: Some(entry),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        })
    };
    let quad_color_pipeline = make_quad_pipeline(
        "quad-color",
        &quad_color_layout,
        "fs_quad_color",
        surface_format,
        Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
    );
    let quad_tex_pipeline = make_quad_pipeline(
        "quad-tex",
        &quad_tex_layout,
        "fs_quad_tex",
        surface_format,
        Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
    );
    let copy_pipeline = make_quad_pipeline(
        "pen-copy",
        &quad_tex_layout,
        "fs_quad_tex",
        wgpu::TextureFormat::Rgba8Unorm,
        Some(wgpu::BlendState::REPLACE),
    );

    let make_uniform = |label| {
        let buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some(label),
            size: 16,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some(label),
            layout: &uniform_layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: buf.as_entire_binding(),
            }],
        });
        (buf, bg)
    };
    let (pen_uniform_buf, pen_uniform_bg) = make_uniform("pen-uniform");
    let (stage_uniform_buf, stage_uniform_bg) = make_uniform("stage-uniform");

    let copy_quad = QuadInstance {
        ndc_rect: [-1.0, -1.0, 1.0, 1.0],
        uv_rect: [0.0, 0.0, 1.0, 1.0],
        color: [1.0; 4],
    };
    let copy_quad_buf = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("copy-quad"),
        size: std::mem::size_of::<QuadInstance>() as u64,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    queue.write_buffer(&copy_quad_buf, 0, bytemuck::bytes_of(&copy_quad));

    Ok(GpuState {
        instance,
        adapter,
        adapter_info,
        device: device.clone(),
        queue,
        device_lost,
        output,
        surface_format,
        uniform_layout,
        texture_layout,
        sampler_nearest,
        sampler_linear,
        line_pipeline,
        stamp_pipeline,
        sprite_pipeline,
        quad_color_pipeline,
        quad_tex_pipeline,
        copy_pipeline,
        pen_uniform_buf,
        pen_uniform_bg,
        stage_uniform_buf,
        stage_uniform_bg,
        line_buf: GpuBuffer::new(&device, "pen-lines", wgpu::BufferUsages::VERTEX, 16 * 1024),
        stamp_buf: GpuBuffer::new(&device, "pen-stamps", wgpu::BufferUsages::VERTEX, 4 * 1024),
        sprite_buf: GpuBuffer::new(&device, "sprites", wgpu::BufferUsages::VERTEX, 4 * 1024),
        quad_buf: GpuBuffer::new(&device, "quads", wgpu::BufferUsages::VERTEX, 4 * 1024),
        copy_quad_buf,
        pen: None,
    })
}

fn request_adapter_and_device(
    instance: &wgpu::Instance,
    backends: wgpu::Backends,
    compatible_surface: Option<&wgpu::Surface<'_>>,
) -> Result<(wgpu::Adapter, wgpu::Device, wgpu::Queue)> {
    let try_adapter =
        |adapter: wgpu::Adapter| -> Result<(wgpu::Adapter, wgpu::Device, wgpu::Queue)> {
            let (device, queue) =
                pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
                    label: Some("fastwarp-player"),
                    ..Default::default()
                }))
                .map_err(|e| anyhow!("request_device ({}): {e}", adapter.get_info().name))?;
            Ok((adapter, device, queue))
        };

    for fallback in [false, true] {
        if let Ok(adapter) =
            pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::HighPerformance,
                force_fallback_adapter: fallback,
                compatible_surface,
                ..Default::default()
            }))
        {
            if let Ok(ok) = try_adapter(adapter) {
                return Ok(ok);
            }
        }
    }
    if compatible_surface.is_none() {
        let mut errors = Vec::new();
        for adapter in pollster::block_on(instance.enumerate_adapters(backends)) {
            let name = adapter.get_info().name;
            match try_adapter(adapter) {
                Ok(ok) => return Ok(ok),
                Err(err) => errors.push(format!("{name}: {err}")),
            }
        }
        if !errors.is_empty() {
            anyhow::bail!("no usable GPU adapter ({})", errors.join("; "));
        }
    }
    anyhow::bail!("no GPU adapter available")
}

/// Picks a non-sRGB 8-bit format so colors match Scratch/Canvas directly without double gamma encoding.
fn pick_surface_format(formats: &[wgpu::TextureFormat]) -> Result<wgpu::TextureFormat> {
    formats
        .iter()
        .copied()
        .find(|f| {
            matches!(
                f,
                wgpu::TextureFormat::Bgra8Unorm | wgpu::TextureFormat::Rgba8Unorm
            )
        })
        .or_else(|| formats.iter().copied().find(|f| !f.is_srgb()))
        .or_else(|| formats.first().copied())
        .context("surface supports no texture formats")
}

fn surface_config(
    surface: &wgpu::Surface<'_>,
    adapter: &wgpu::Adapter,
    width: u32,
    height: u32,
    format: wgpu::TextureFormat,
) -> wgpu::SurfaceConfiguration {
    let caps = surface.get_capabilities(adapter);
    let alpha_mode = if caps.alpha_modes.contains(&wgpu::CompositeAlphaMode::Opaque) {
        wgpu::CompositeAlphaMode::Opaque
    } else {
        wgpu::CompositeAlphaMode::Auto
    };
    wgpu::SurfaceConfiguration {
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
        format,
        color_space: wgpu::SurfaceColorSpace::Auto,
        width: width.max(1),
        height: height.max(1),
        present_mode: wgpu::PresentMode::Fifo,
        desired_maximum_frame_latency: 1,
        alpha_mode,
        view_formats: vec![],
    }
}

fn create_offscreen_texture(
    device: &wgpu::Device,
    width: u32,
    height: u32,
) -> (wgpu::Texture, wgpu::TextureView) {
    let texture = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("offscreen-target"),
        size: wgpu::Extent3d {
            width: width.max(1),
            height: height.max(1),
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
    (texture, view)
}

fn create_pen_target(
    device: &wgpu::Device,
    texture_layout: &wgpu::BindGroupLayout,
    nearest: &wgpu::Sampler,
    linear: &wgpu::Sampler,
    width: u32,
    height: u32,
) -> PenTarget {
    let texture = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("pen-layer"),
        size: wgpu::Extent3d {
            width: width.max(1),
            height: height.max(1),
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format: wgpu::TextureFormat::Rgba8Unorm,
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    });
    let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
    let bg = |sampler| {
        device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("pen-bg"),
            layout: texture_layout,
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
    let (bg_nearest, bg_linear) = (bg(nearest), bg(linear));
    PenTarget {
        _texture: texture,
        view,
        bg_nearest,
        bg_linear,
        width,
        height,
    }
}

#[cfg(test)]
mod tests;
