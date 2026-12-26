use std::{
    cell::RefCell,
    collections::{BTreeSet, VecDeque},
    hash::{Hash, Hasher},
    ops::Range,
    rc::Rc,
    sync::{Arc, Weak},
};

use egui::{Color32, Context, Pos2, Rect, Stroke, Vec2, pos2, vec2};
use rustc_hash::{FxHashMap, FxHashSet};
use rw_addons::theme::StackAppearance;
use rw_theme::text::{self, Font, TextDirection, TextStyle, Weight};
use serde_json::Value;

use crate::{
    definitions::{
        Arg, CALLBACK_OPTION_VALUE, Definition, Definitions, Palette, RowAlign, Shape,
        block_msg_or, definition, message, parse_color, value_text,
    },
    geometry::{self, *},
    model::{Block, Id, ProcPart, Socket, Workspace, parse_proccode},
};

#[derive(Clone, Debug)]
pub(crate) enum Visual {
    Text {
        text: String,
        at: Pos2,
        size: f32,
        color: Color32,
        /// CSS `direction` this label shapes with.
        direction: TextDirection,
        /// Whether the glyphs live inside a scratch-blocks `fieldGroup_` (editable field,
        /// dropdown, variable pill) rather than a bare `FieldLabel`/block label. Only the former
        /// take the zebra-striping CSS filter (`addons/zebra-striping/userscript.js:28-41`).
        field_group: bool,
    },
    Image {
        source: String,
        rect: Rect,
        flip_x: bool,
    },
    Separator {
        rect: Rect,
        color: Color32,
    },
    DropdownBox {
        rect: Rect,
        fill: Color32,
        border: Color32,
    },
    Matrix {
        at: Pos2,
        cells: [bool; 25],
        off: Color32,
    },
}

#[derive(Clone, Debug)]
pub(crate) struct FieldHit {
    pub arg: Rc<Arg>,
    pub rect: Rect,
}

#[derive(Clone)]
pub(crate) struct Port {
    pub socket: Socket,
    pub at: Pos2,
    pub statement: bool,
    pub check: Value,
}

pub(crate) struct PlacedBlock {
    pub id: Id,
    pub at: Pos2,
    /// Outline bounds in workspace units (includes the hat/notch overhang).
    pub bounds: Rect,
    /// `bounds` widened for everything painted outside the outline (1wu stroke, glyph ink,
    /// chevrons, icons), used by the per-frame viewport culling.
    pub ink: Rect,
    /// Text runs for this block inside [`TextScene`].
    pub run_range: Range<usize>,
    /// Fallback SVG icons for this block inside [`Layout::fallback_images`].
    pub image_range: Range<usize>,
    pub measure: Arc<Measure>,
    /// `Blockly.Block.prototype.getColourTertiary()` for this block (scratch-blocks
    /// core/block.js:799-806): its category's tertiary colour, or the parent's tertiary when the
    /// block renders shadowed (`core/block_svg.js:338-346`). An attached comment strokes its bubble
    /// and connector line with this (`core/scratch_block_comment.js:286-294`).
    pub tertiary: Color32,
}

/// A contiguous run of placed blocks with their union bounds.
///
/// Stacks are frequently very tall (a hostile project can chain thousands of blocks), so painting,
/// text rasterization and hit-testing walk chunks: only chunks whose ink intersects the viewport
/// are touched, and the rest cost one rectangle test each.
pub(crate) struct Chunk {
    /// Union of the member blocks' outline bounds.
    pub bounds: Rect,
    /// Union of the member blocks' [`PlacedBlock::ink`].
    pub ink: Rect,
    /// Range into [`Script::blocks`].
    pub blocks: Range<usize>,
    /// Text run range for the member blocks.
    pub runs: Range<usize>,
    /// Fallback image range for the member blocks.
    pub images: Range<usize>,
}

/// Blocks per [`Chunk`]: 32 keeps a tall stack at ~1 chunk per screenful at the default zoom while
/// making the per-frame chunk scan negligible for normal scripts.
pub(crate) const CHUNK_BLOCKS: usize = 32;
/// Safety margin around a block's ink bounds: covers the outline stroke plus antialiasing at any
/// zoom, dropdown chevrons and the custom-block-text shadow offset.
pub(crate) const CULL_MARGIN: f32 = 4.0;

#[derive(Clone)]
pub(crate) struct Measure {
    pub outline: Outline,
    /// Cat-hat body outlines for the ear-flick frames. `None` unless this is a cat-block hat, in
    /// which case `[left-down, right-down]` mirror `cat-blocks/userscript.js:146-171`.
    pub cat_flick_outlines: Option<[Outline; 2]>,
    pub colors: [Color32; 3],
    pub quaternary: Color32,
    pub arrow_color: Color32,
    pub empty_color: Color32,
    pub decorations: Vec<Visual>,
    pub fields: Vec<FieldHit>,
    pub ports: Vec<Port>,
    pub children: Vec<(Id, Vec2)>,
    pub empty: Vec<(Outline, Vec2)>,
    pub stack_height: f32,
    pub stack_width: f32,
    pub tail_has_next: bool,
}

/// Mirrors `Blockly.scratchBlocksUtils.isShadowArgumentReporter`: shadow argument reporters inside
/// `procedures_prototype` render with their own primary fill and tertiary stroke rather than as
/// shadowed blocks.
fn is_shadow_argument_reporter(block: &Block) -> bool {
    block.shadow
        && matches!(
            block.opcode.as_str(),
            "argument_reporter_boolean" | "argument_reporter_string_number"
        )
}

/// Mirrors `Blockly.BlockSvg.prototype.updateColour`'s `renderShadowed`, plus `scratch-vm`'s
/// `serialization/sb3.js` invariant that `procedures_prototype` is always a shadow block.
fn renders_as_shadow(block: &Block) -> bool {
    (block.shadow || block.opcode == "procedures_prototype") && !is_shadow_argument_reporter(block)
}

/// Geometry held for one [`Chunk`] inside a [`SolidBatch`].
#[derive(Clone)]
struct ChunkGeometry {
    vertices: Range<usize>,
    indices: Range<u32>,
}

/// One change to a [`SolidBatch`] after it was handed to the renderer, replayed as partial GPU
/// uploads instead of copying the whole (tens of megabytes) batch again.
#[derive(Clone)]
pub(crate) enum SolidChange {
    /// A chunk's vertices and indices were appended at the end of the batch.
    Appended {
        revision: u64,
        vertices: Range<usize>,
        indices: Range<u32>,
    },
    /// Every baked chunk of one script was moved in the vertex buffer by `translate_script`.
    Translated { revision: u64, script: usize },
    /// The batch was compacted in place; all offsets may have changed.
    Rewritten { revision: u64 },
}

impl SolidChange {
    pub fn revision(&self) -> u64 {
        match self {
            Self::Appended { revision, .. }
            | Self::Translated { revision, .. }
            | Self::Rewritten { revision } => *revision,
        }
    }
}

/// Unified world-space solid geometry (blocks, borders, sockets, separators, dropdown boxes,
/// matrices, and dropdown arrows) for the chunks near the viewport.
///
/// Chunks are appended to the shared vertex/index buffers and stay at stable offsets until the
/// batch is compacted, so panning can drop far chunks and add newly visible ones without moving
/// or re-uploading the chunks that remain.
#[derive(Clone)]
pub(crate) struct SolidBatch {
    /// Identifies the `Layout` that owns this batch, stable across `cover` rebuilds so the GPU
    /// buffers can be reused and updated in place.
    pub lineage: Arc<()>,
    /// Identity of this batch allocation, shared by a copy-on-write clone but not by a fresh batch.
    /// Tint caches weakly reference this token; weakly referencing the batch itself would make
    /// every later `Arc::make_mut` copy all of its large geometry buffers.
    identity: Arc<()>,
    pub vertices: Vec<SolidVertex>,
    pub indices: Vec<u32>,
    /// Geometry of each script's [`Chunk`]; `None` when the chunk is not currently held.
    chunk_geometry: Vec<Vec<Option<ChunkGeometry>>>,
    /// Whether every block of a held chunk is baked (false for a visible-only partial bake).
    chunk_complete: Vec<Vec<bool>>,
    /// Revision of each chunk's geometry, bumped whenever its block set changes.
    chunk_revision: Vec<Vec<u64>>,
    /// Which blocks have geometry in the held chunk geometry.
    baked_blocks: Vec<Vec<bool>>,
    /// Vertex slice of each block's outline, per script; empty outside the covered window.
    path_vertices: Vec<Vec<Range<usize>>>,
    /// Released vertex/index ranges that new chunks can be baked into.
    free_vertices: Vec<Range<usize>>,
    free_indices: Vec<Range<u32>>,
    live_vertices: usize,
    live_indices: usize,
    /// Monotonic revision bumped by every change to vertices or indices.
    pub revision: u64,
    /// Revision of the last full rewrite; an uploader older than this must upload everything.
    pub full_revision: u64,
    /// Recent changes after `revision`, in order, for partial `queue.write_buffer` updates.
    pub changes: Vec<SolidChange>,
}

impl Default for SolidBatch {
    fn default() -> Self {
        Self::new(Arc::new(()))
    }
}

/// Grow geometry vectors by a bounded factor instead of `Vec`'s implicit doubling.
///
/// A wasm linear-memory high water mark never shrinks, so the spare half of a doubled large
/// vector remains visible for the rest of the session even after the vector later compacts.
fn reserve_controlled<T>(vec: &mut Vec<T>, required: usize) {
    let capacity = vec.capacity();
    if capacity >= required {
        return;
    }
    let target = required
        .max(capacity.saturating_add(capacity / 4).saturating_add(1))
        .max(256);
    vec.reserve_exact(target.saturating_sub(vec.len()));
    debug_assert!(vec.capacity() >= required);
}

impl SolidBatch {
    fn new(lineage: Arc<()>) -> Self {
        Self {
            lineage,
            identity: Arc::new(()),
            vertices: Vec::new(),
            indices: Vec::new(),
            chunk_geometry: Vec::new(),
            chunk_complete: Vec::new(),
            chunk_revision: Vec::new(),
            baked_blocks: Vec::new(),
            path_vertices: Vec::new(),
            free_vertices: Vec::new(),
            free_indices: Vec::new(),
            live_vertices: 0,
            live_indices: 0,
            revision: 0,
            full_revision: 0,
            changes: Vec::new(),
        }
    }

    /// Continue the numbering of the batch that this one replaces under the same lineage.
    ///
    /// The renderer tells from the revision alone what its buffers hold. A replacement that counts
    /// from zero again looks uploaded already, and is drawn from the old vertices and indices.
    fn continue_from(&mut self, replaced: &SolidBatch) {
        if replaced.revision == 0 && replaced.indices.is_empty() {
            return; // Nothing was ever uploaded.
        }
        self.revision = replaced.revision.wrapping_add(1);
        self.full_revision = self.revision;
        self.chunk_revision
            .iter_mut()
            .flatten()
            .for_each(|revision| *revision = self.revision);
        self.changes = vec![SolidChange::Rewritten {
            revision: self.revision,
        }];
    }

    fn ensure_scripts(&mut self, scripts: &[Script]) {
        if self.chunk_geometry.len() != scripts.len() {
            self.chunk_geometry = scripts
                .iter()
                .map(|script| vec![None; script.chunks.len()])
                .collect();
            self.chunk_complete = scripts
                .iter()
                .map(|script| vec![false; script.chunks.len()])
                .collect();
            self.chunk_revision = scripts
                .iter()
                .map(|script| vec![0; script.chunks.len()])
                .collect();
            self.baked_blocks = scripts
                .iter()
                .map(|script| vec![false; script.blocks.len()])
                .collect();
            self.path_vertices = scripts
                .iter()
                .map(|script| vec![0..0; script.blocks.len()])
                .collect();
            return;
        }
        // A deferred script grows chunks (and possibly changes block order) when it is
        // materialized; reset just that script's slots so `cover` bakes its new chunks.
        for (si, script) in scripts.iter().enumerate() {
            if self.chunk_geometry[si].len() != script.chunks.len()
                || self.baked_blocks[si].len() != script.blocks.len()
            {
                self.chunk_geometry[si] = vec![None; script.chunks.len()];
                self.chunk_complete[si] = vec![false; script.chunks.len()];
                self.chunk_revision[si] = vec![0; script.chunks.len()];
                self.baked_blocks[si] = vec![false; script.blocks.len()];
                self.path_vertices[si] = vec![0..0; script.blocks.len()];
            }
        }
    }

    /// Stable identity of this batch allocation for render caches.
    ///
    /// This is deliberately outside the batch `Arc`: a weak reference to the batch itself makes
    /// `Arc::get_mut`/`Arc::make_mut` fail and copy every vertex while the cache exists.
    pub(crate) fn identity(&self) -> &Arc<()> {
        &self.identity
    }

    pub fn has_chunk(&self, script: usize, chunk: usize) -> bool {
        self.chunk_geometry
            .get(script)
            .and_then(|chunks| chunks.get(chunk))
            .is_some_and(Option::is_some)
    }

    pub fn is_chunk_complete(&self, script: usize, chunk: usize) -> bool {
        self.chunk_complete
            .get(script)
            .and_then(|chunks| chunks.get(chunk))
            .copied()
            .unwrap_or(false)
    }

    pub fn chunk_revision(&self, script: usize, chunk: usize) -> u64 {
        self.chunk_revision
            .get(script)
            .and_then(|chunks| chunks.get(chunk))
            .copied()
            .unwrap_or(0)
    }

    pub fn is_block_baked(&self, script: usize, block: usize) -> bool {
        self.baked_blocks
            .get(script)
            .and_then(|blocks| blocks.get(block))
            .copied()
            .unwrap_or(false)
    }

    pub fn chunk_revisions(&self) -> &[Vec<u64>] {
        &self.chunk_revision
    }

    /// Every `(script, chunk)` whose solid geometry is currently held.
    pub fn held_chunks(&self) -> impl Iterator<Item = (usize, usize)> + '_ {
        self.chunk_geometry
            .iter()
            .enumerate()
            .flat_map(|(script, chunks)| {
                chunks
                    .iter()
                    .enumerate()
                    .filter_map(move |(chunk, geometry)| geometry.is_some().then_some((script, chunk)))
            })
    }

    /// Index slice of one [`Chunk`], empty when the batch does not hold it.
    pub fn chunk_indices(&self, script: usize, chunk: usize) -> Range<u32> {
        self.chunk_geometry
            .get(script)
            .and_then(|chunks| chunks.get(chunk))
            .and_then(Option::as_ref)
            .map(|geometry| geometry.indices.clone())
            .unwrap_or(0..0)
    }

    /// Adjacent affine vertex ranges of one script's held chunks, coalesced for upload/tinting.
    pub fn script_vertex_runs(&self, script: usize) -> Vec<Range<usize>> {
        let mut runs: Vec<Range<usize>> = Vec::new();
        for geometry in self
            .chunk_geometry
            .get(script)
            .into_iter()
            .flatten()
            .flatten()
        {
            let range = geometry.vertices.clone();
            if range.is_empty() {
                continue;
            }
            if let Some(last) = runs.last_mut()
                && last.end == range.start
            {
                last.end = range.end;
            } else {
                runs.push(range);
            }
        }
        runs
    }

    /// Vertex slice of one block's outline, empty when the batch does not hold it.
    pub fn path_vertices(&self, (script, block): (usize, usize)) -> Range<usize> {
        self.path_vertices
            .get(script)
            .and_then(|blocks| blocks.get(block))
            .cloned()
            .unwrap_or(0..0)
    }

    fn dead_vertices(&self) -> usize {
        self.vertices.len().saturating_sub(self.live_vertices)
    }

    fn dead_indices(&self) -> usize {
        self.indices.len().saturating_sub(self.live_indices)
    }

    fn alloc_vertices(&mut self, len: usize) -> usize {
        if len == 0 {
            return self.vertices.len();
        }
        let mut best: Option<usize> = None;
        for (index, range) in self.free_vertices.iter().enumerate() {
            let available = range.end - range.start;
            if available >= len
                && best.is_none_or(|b| {
                    available
                        < self.free_vertices[b].end - self.free_vertices[b].start
                })
            {
                best = Some(index);
            }
        }
        if let Some(index) = best {
            let range = self.free_vertices.swap_remove(index);
            if range.end - range.start > len {
                self.free_vertices.push(range.start + len..range.end);
            }
            range.start
        } else {
            let start = self.vertices.len();
            let required = start + len;
            reserve_controlled(&mut self.vertices, required);
            self.vertices
                .resize(required, SolidVertex::solid([0.0, 0.0], [0, 0, 0, 0]));
            start
        }
    }

    fn alloc_indices(&mut self, len: usize) -> usize {
        if len == 0 {
            return self.indices.len();
        }
        let mut best: Option<usize> = None;
        for (index, range) in self.free_indices.iter().enumerate() {
            let available = (range.end - range.start) as usize;
            if available >= len
                && best.is_none_or(|b| {
                    available
                        < (self.free_indices[b].end - self.free_indices[b].start) as usize
                })
            {
                best = Some(index);
            }
        }
        if let Some(index) = best {
            let range = self.free_indices.swap_remove(index);
            if (range.end - range.start) as usize > len {
                self.free_indices
                    .push(range.start + len as u32..range.end);
            }
            range.start as usize
        } else {
            let start = self.indices.len();
            let required = start + len;
            reserve_controlled(&mut self.indices, required);
            self.indices.resize(required, 0);
            start
        }
    }

    /// Forget every baked chunk while keeping the vertex/index allocations themselves.
    ///
    /// Zoom-bucket changes only need denser or coarser curve tessellation; the measured block
    /// layout is unchanged. Clearing the vectors in place lets the bake reuse their existing
    /// capacity instead of overlapping a fresh large allocation with the old one.
    fn clear_geometry(&mut self, scripts: &[Script]) {
        self.vertices.clear();
        self.indices.clear();
        self.free_vertices.clear();
        self.free_indices.clear();
        self.live_vertices = 0;
        self.live_indices = 0;
        self.ensure_scripts(scripts);
        for chunks in &mut self.chunk_geometry {
            for geometry in chunks {
                *geometry = None;
            }
        }
        for chunks in &mut self.chunk_complete {
            chunks.fill(false);
        }
        for chunks in &mut self.chunk_revision {
            chunks.fill(0);
        }
        for blocks in &mut self.baked_blocks {
            blocks.fill(false);
        }
        for blocks in &mut self.path_vertices {
            for path in blocks {
                *path = 0..0;
            }
        }
        self.revision = self.revision.wrapping_add(1);
        self.full_revision = self.revision;
        self.changes.clear();
        self.changes.push(SolidChange::Rewritten {
            revision: self.revision,
        });
    }

    fn drop_chunk(&mut self, script: usize, chunk: usize, blocks: Range<usize>) {
        if let Some(geometry) = self
            .chunk_geometry
            .get_mut(script)
            .and_then(|chunks| chunks.get_mut(chunk))
            .and_then(Option::take)
        {
            self.live_vertices -= geometry.vertices.len();
            self.live_indices -= geometry.indices.len();
            self.free_vertices.push(geometry.vertices);
            self.free_indices.push(geometry.indices);
            for block in blocks {
                if let Some(path) = self
                    .path_vertices
                    .get_mut(script)
                    .and_then(|paths| paths.get_mut(block))
                {
                    *path = 0..0;
                }
                if let Some(baked) = self
                    .baked_blocks
                    .get_mut(script)
                    .and_then(|blocks| blocks.get_mut(block))
                {
                    *baked = false;
                }
            }
            if let Some(complete) = self
                .chunk_complete
                .get_mut(script)
                .and_then(|chunks| chunks.get_mut(chunk))
            {
                *complete = false;
            }
        }
    }
}

/// Workspaces up to this many blocks keep the geometry of every block, so panning them never
/// rebuilds anything. Larger ones hold what is near the viewport: a rounded block takes some 27 KB.
const WHOLE_GEOMETRY_BLOCKS: usize = 1000;

/// Placed blocks [`Layout::prefetch`] may bake ahead of the viewport in one frame while the margin
/// is being filled. One chunk per frame keeps each scroll frame's bake work small.
pub(crate) const COVER_PREFETCH_BLOCKS: usize = 32;

#[derive(Clone, Copy)]
pub(crate) struct TextRun {
    pub string_id: u32,
    pub world_pos: Pos2,
    pub world_size: f32,
    pub world_advance: f32,
    pub color: Color32,
    /// CSS `direction` this run shapes with (see [`block_field_direction`]).
    pub direction: TextDirection,
}

/// Unified world-space text scene with deduplicated unique strings for GPU atlas rendering.
#[derive(Clone, Default)]
pub(crate) struct TextScene {
    pub unique_strings: Vec<String>,
    pub runs: Vec<TextRun>,
    pub script_run_ranges: Vec<Range<usize>>,
    /// Run range of each script's [`Chunk`], aligned with [`Layout::scripts`].
    pub chunk_run_ranges: Vec<Vec<Range<usize>>>,
    /// Run range of each block and block range of each chunk, for partial-chunk text.
    pub block_run_ranges: Vec<Vec<Range<usize>>>,
    pub chunk_block_ranges: Vec<Vec<Range<usize>>>,
    pub weight: Weight,
    pub shadow: bool,
    /// Monotonic revision bumped by `Layout::translate_script` for surgical GPU text vertex updates.
    pub revision: u64,
    /// `(revision, script_idx, delta)` log of recent script translations.
    pub translated_scripts: Vec<(u64, usize, Vec2)>,
}

#[derive(Clone)]
pub(crate) struct ImageInstance {
    pub source: String,
    pub rect: Rect,
    pub opacity: f32,
    pub flip_x: bool,
}

pub(crate) struct Script {
    pub opacity: f32,
    pub root: Id,
    pub blocks: Vec<PlacedBlock>,
    pub bounds: Rect,
    pub image_range: Range<usize>,
    /// Contiguous block groups with precomputed bounds, used for per-frame viewport culling.
    pub chunks: Vec<Chunk>,
}


/// Cached solid geometry for one block visual, in block-local coordinates.
///
/// A large project repeats a handful of shapes across thousands of blocks (the same statement
/// with different variable values, the same shadow reporter with different numbers). Triangulating
/// a block's outline and decorations is the dominant cost of baking a newly visible chunk, so the
/// result is kept per visual and copied into the batch with a translation. The key is a hash of
/// everything that affects the solid triangles; the stored [`Measure`] is compared on a hit so a
/// collision can never draw another block's shape.
struct BakedGeometry {
    measure: Arc<Measure>,
    flatten: Flatten,
    vertices: Vec<SolidVertex>,
    indices: Vec<u32>,
    path_len: usize,
}

const BAKED_GEOMETRY_CAP: usize = 512;

#[derive(Default)]
struct BakedGeometryCache {
    entries: FxHashMap<u64, BakedGeometry>,
    order: VecDeque<u64>,
}

thread_local! {
    static BAKED_GEOMETRY: RefCell<BakedGeometryCache> =
        RefCell::new(BakedGeometryCache::default());
}

fn hash_f32(h: &mut impl Hasher, value: f32) {
    value.to_bits().hash(h);
}

fn hash_rect(h: &mut impl Hasher, rect: Rect) {
    hash_f32(h, rect.min.x);
    hash_f32(h, rect.min.y);
    hash_f32(h, rect.max.x);
    hash_f32(h, rect.max.y);
}

fn hash_color(h: &mut impl Hasher, color: Color32) {
    color.to_array().hash(h);
}

fn hash_outline(h: &mut impl Hasher, outline: &Outline) {
    hash_f32(h, outline.size.x);
    hash_f32(h, outline.size.y);
    (outline.shape as u8).hash(h);
    outline.mouths.len().hash(h);
    for mouth in &outline.mouths {
        hash_f32(h, mouth.top);
        hash_f32(h, mouth.height);
        hash_f32(h, mouth.edge);
        mouth.bottom_notch.hash(h);
    }
    outline.define_hat.hash(h);
    outline.rtl.hash(h);
    hash_f32(h, outline.scale.padding);
    hash_f32(h, outline.scale.corner);
    hash_f32(h, outline.scale.notch);
    outline.scale.custom.hash(h);
    let ears = match outline.cat_ears {
        None => 0u8,
        Some(geometry::CatEars::Up) => 1,
        Some(geometry::CatEars::LeftDown) => 2,
        Some(geometry::CatEars::RightDown) => 3,
    };
    ears.hash(h);
    hash_f32(h, outline.flatten.px_per_wu);
}

#[derive(PartialEq)]
enum SolidDecoration {
    Separator {
        rect: Rect,
        color: Color32,
    },
    DropdownBox {
        rect: Rect,
        fill: Color32,
        border: Color32,
    },
    Matrix {
        at: Pos2,
        cells: [bool; 25],
        off: Color32,
    },
    Arrow {
        rect: Rect,
    },
}

fn solid_decorations(measure: &Measure) -> impl Iterator<Item = SolidDecoration> {
    measure.decorations.iter().filter_map(|decoration| match decoration {
        Visual::Separator { rect, color } => Some(SolidDecoration::Separator {
            rect: *rect,
            color: *color,
        }),
        Visual::DropdownBox { rect, fill, border } => Some(SolidDecoration::DropdownBox {
            rect: *rect,
            fill: *fill,
            border: *border,
        }),
        Visual::Matrix { at, cells, off } => Some(SolidDecoration::Matrix {
            at: *at,
            cells: *cells,
            off: *off,
        }),
        Visual::Image { source, rect, .. } if source == "dropdown-arrow.svg" => {
            Some(SolidDecoration::Arrow { rect: *rect })
        }
        _ => None,
    })
}

fn bake_visual(
    visual: &Measure,
    at: Pos2,
    marker: Option<Color32>,
    flatten: Flatten,
    vertices: &mut Vec<SolidVertex>,
    indices: &mut Vec<u32>,
    scratch: &mut TriangulateScratch,
) -> Range<usize> {
    let path_start = vertices.len();
    triangulate_outline(
        &visual.outline,
        at.to_vec2(),
        marker.unwrap_or(visual.colors[0]),
        if marker.is_some() {
            Stroke::NONE
        } else {
            Stroke::new(1.0, visual.colors[2])
        },
        vertices,
        indices,
        scratch,
    );
    let path = path_start..vertices.len();
    for (empty, offset) in &visual.empty {
        triangulate_outline(
            empty,
            at.to_vec2() + *offset,
            visual.empty_color,
            Stroke::NONE,
            vertices,
            indices,
            scratch,
        );
    }
    for decoration in &visual.decorations {
        match decoration {
            Visual::Separator { rect, color } => {
                push_rect(
                    vertices,
                    indices,
                    rect.translate(at.to_vec2()),
                    *color,
                );
            }
            Visual::DropdownBox { rect, fill, border } => {
                push_rounded_rect(
                    vertices,
                    indices,
                    rect.translate(at.to_vec2()),
                    CORNER,
                    *fill,
                    Stroke::new(1.0, *border),
                    scratch,
                    flatten,
                );
            }
            Visual::Matrix {
                at: local_at,
                cells,
                off,
            } => {
                push_matrix(
                    vertices,
                    indices,
                    *local_at + at.to_vec2(),
                    cells,
                    *off,
                    1.0,
                );
            }
            Visual::Image { source, rect, .. } if source == "dropdown-arrow.svg" => {
                push_dropdown_arrow(
                    vertices,
                    indices,
                    rect.translate(at.to_vec2()),
                    1.0,
                    visual.arrow_color,
                    flatten,
                );
            }
            Visual::Image { .. } | Visual::Text { .. } => {}
        }
    }
    path
}


fn bake_geometry_hash(measure: &Measure) -> u64 {
    let mut h = rustc_hash::FxHasher::default();
    hash_outline(&mut h, &measure.outline);
    hash_color(&mut h, measure.colors[0]);
    hash_color(&mut h, measure.colors[2]);
    hash_color(&mut h, measure.arrow_color);
    hash_color(&mut h, measure.empty_color);
    measure.empty.len().hash(&mut h);
    for (outline, offset) in &measure.empty {
        hash_outline(&mut h, outline);
        hash_f32(&mut h, offset.x);
        hash_f32(&mut h, offset.y);
    }
    for decoration in solid_decorations(measure) {
        match decoration {
            SolidDecoration::Separator { rect, color } => {
                0u8.hash(&mut h);
                hash_rect(&mut h, rect);
                hash_color(&mut h, color);
            }
            SolidDecoration::DropdownBox { rect, fill, border } => {
                1u8.hash(&mut h);
                hash_rect(&mut h, rect);
                hash_color(&mut h, fill);
                hash_color(&mut h, border);
            }
            SolidDecoration::Matrix { at, cells, off } => {
                2u8.hash(&mut h);
                hash_f32(&mut h, at.x);
                hash_f32(&mut h, at.y);
                cells.hash(&mut h);
                hash_color(&mut h, off);
            }
            SolidDecoration::Arrow { rect } => {
                3u8.hash(&mut h);
                hash_rect(&mut h, rect);
            }
        }
    }
    h.finish()
}

fn outline_eq(a: &Outline, b: &Outline) -> bool {
    a.size == b.size
        && a.shape == b.shape
        && a.define_hat == b.define_hat
        && a.rtl == b.rtl
        && a.scale == b.scale
        && a.cat_ears == b.cat_ears
        && a.flatten == b.flatten
        && a.mouths.len() == b.mouths.len()
        && a.mouths.iter().zip(&b.mouths).all(|(x, y)| {
            x.top == y.top
                && x.height == y.height
                && x.edge == y.edge
                && x.bottom_notch == y.bottom_notch
        })
}

fn bake_geometry_matches(a: &Measure, flatten_a: Flatten, b: &Measure, flatten_b: Flatten) -> bool {
    flatten_a == flatten_b
        && outline_eq(&a.outline, &b.outline)
        && a.colors[0] == b.colors[0]
        && a.colors[2] == b.colors[2]
        && a.arrow_color == b.arrow_color
        && a.empty_color == b.empty_color
        && a.empty.len() == b.empty.len()
        && a.empty.iter().zip(&b.empty).all(|((oa, offa), (ob, offb))| {
            outline_eq(oa, ob) && offa == offb
        })
        && solid_decorations(a).eq(solid_decorations(b))
}

/// Append the cached triangles of `visual` at `at` to the batch, or bake and remember them.
/// Returns the vertex range of the main outline (used by path fills).
fn append_baked_visual(
    visual: &Arc<Measure>,
    flatten: Flatten,
    at: Pos2,
    vertices: &mut Vec<SolidVertex>,
    indices: &mut Vec<u32>,
    scratch: &mut TriangulateScratch,
) -> Range<usize> {
    let hash = bake_geometry_hash(visual);
    let hit = BAKED_GEOMETRY.with(|cache| {
        let cache = cache.borrow();
        let entry = cache.entries.get(&hash)?;
        if !bake_geometry_matches(&entry.measure, entry.flatten, visual, flatten) {
            return None;
        }
        let base_v = vertices.len();
        vertices.extend(entry.vertices.iter().map(|vertex| {
            let mut vertex = *vertex;
            vertex.pos[0] += at.x;
            vertex.pos[1] += at.y;
            vertex
        }));
        let base = base_v as u32;
        indices.extend(entry.indices.iter().map(|&index| base + index));
        Some(base_v..base_v + entry.path_len)
    });
    if let Some(range) = hit {
        return range;
    }
    let mut baked_vertices = Vec::new();
    let mut baked_indices = Vec::new();
    let path = bake_visual(
        visual,
        Pos2::ZERO,
        None,
        flatten,
        &mut baked_vertices,
        &mut baked_indices,
        scratch,
    );
    let path_len = path.len();
    BAKED_GEOMETRY.with(|cache| {
        let mut cache = cache.borrow_mut();
        while cache.entries.len() >= BAKED_GEOMETRY_CAP {
            let Some(oldest) = cache.order.pop_front() else {
                break;
            };
            cache.entries.remove(&oldest);
        }
        cache.order.push_back(hash);
        cache.entries.insert(
            hash,
            BakedGeometry {
                measure: Arc::clone(visual),
                flatten,
                vertices: baked_vertices,
                indices: baked_indices,
                path_len,
            },
        );
    });
    // Reuse the entry we just stored so the append path exists once.
    BAKED_GEOMETRY.with(|cache| {
        let cache = cache.borrow();
        let entry = cache.entries.get(&hash).expect("just inserted");
        let base_v = vertices.len();
        vertices.extend(entry.vertices.iter().map(|vertex| {
            let mut vertex = *vertex;
            vertex.pos[0] += at.x;
            vertex.pos[1] += at.y;
            vertex
        }));
        let base = base_v as u32;
        indices.extend(entry.indices.iter().map(|&index| base + index));
        base_v..base_v + entry.path_len
    })
}

/// Group a script's placed blocks into [`CHUNK_BLOCKS`]-sized runs with precomputed bounds.
///
/// The chunks let painting, text rasterization and hit-testing skip whole screenfuls of a very tall
/// stack with one rectangle test instead of walking every block in it.
fn build_chunks(script: &Script, run_start: usize) -> Vec<Chunk> {
    let mut chunks = Vec::with_capacity(script.blocks.len().div_ceil(CHUNK_BLOCKS));
    for (chunk_idx, blocks) in script.blocks.chunks(CHUNK_BLOCKS).enumerate() {
        let first = chunk_idx * CHUNK_BLOCKS;
        let last = first + blocks.len();
        let bounds = blocks
            .iter()
            .fold(Rect::NOTHING, |acc, block| acc.union(block.bounds));
        let ink = blocks
            .iter()
            .fold(Rect::NOTHING, |acc, block| acc.union(block.ink));
        let runs = blocks.first().map_or(run_start, |b| b.run_range.start)
            ..blocks.last().map_or(run_start, |b| b.run_range.end);
        let images = blocks.first().map_or(0, |b| b.image_range.start)
            ..blocks.last().map_or(0, |b| b.image_range.end);
        chunks.push(Chunk {
            bounds,
            ink,
            blocks: first..last,
            runs,
            images,
        });
    }
    chunks
}

impl Measure {
    /// Bounds of everything this block paints, in workspace units.
    ///
    /// Fed into [`PlacedBlock::ink`] so culling cannot clip a glyph, chevron, icon or the 1wu
    /// outline stroke. Text widths are over-estimated here on purpose: a too-wide box only culls
    /// in a few more blocks at the viewport edge, a too-narrow one would clip text.
    pub fn ink_bounds(&self, at: Pos2) -> Rect {
        let mut ink = self.outline.bounds();
        for decoration in &self.decorations {
            match decoration {
                Visual::Text { at: pos, size, text, .. } => {
                    // `pos` is the left-anchored top row of the label, and `text` is painted from an
                    // alphabetic baseline ~0.26em below it, so glyph ink extends both above and below
                    // the box. Pad generously: an over-wide box only culls in a few more blocks, a
                    // narrow one would clip a glyph.
                    let width = (text.chars().count() as f32) * size + size;
                    ink = ink.union(Rect::from_min_size(*pos, vec2(width, *size)).expand(*size));
                }
                Visual::Image { rect, .. }
                | Visual::Separator { rect, .. }
                | Visual::DropdownBox { rect, .. } => ink = ink.union(*rect),
                Visual::Matrix { at: pos, .. } => {
                    ink = ink.union(Rect::from_min_size(
                        *pos,
                        vec2(crate::special_fields::MATRIX_WIDTH, 26.0),
                    ));
                }
            }
        }
        for (empty, offset) in &self.empty {
            ink = ink.union(empty.bounds().translate(*offset));
        }
        // Nested children (input reporters, statement stacks) are placed as their own
        // [`PlacedBlock`] right after their parent, so their ink belongs to their own block and to
        // the same chunk range. Unioning a child's stack extent here would make every block in a
        // long chain span the whole remaining stack (a block's `stack_height`/`stack_width` include
        // its `next` subtree), collapsing chunk culling to "everything is visible".
        ink.translate(at.to_vec2())
    }
}

const SPATIAL_CELL_SIZE: f32 = 256.0;

#[derive(Default)]
pub(crate) struct SpatialGrid {
    cells: FxHashMap<(i32, i32), Vec<(u32, u32)>>,
}

impl SpatialGrid {
    fn cell_range(bounds: Rect) -> (i32, i32, i32, i32) {
        let min_x = (bounds.min.x / SPATIAL_CELL_SIZE).floor() as i32;
        let max_x = (bounds.max.x / SPATIAL_CELL_SIZE).floor() as i32;
        let min_y = (bounds.min.y / SPATIAL_CELL_SIZE).floor() as i32;
        let max_y = (bounds.max.y / SPATIAL_CELL_SIZE).floor() as i32;
        (min_x, max_x, min_y, max_y)
    }

    fn build(scripts: &[Script], draw_order: &[usize]) -> Self {
        let total_blocks: usize = scripts.iter().map(|s| s.blocks.len()).sum();
        let mut cells: FxHashMap<(i32, i32), Vec<(u32, u32)>> =
            FxHashMap::with_capacity_and_hasher((total_blocks / 4).max(16), Default::default());
        for &si in draw_order {
            let Some(script) = scripts.get(si) else {
                continue;
            };
            let si = si as u32;
            for (bi, block) in script.blocks.iter().enumerate() {
                if !block.bounds.is_positive() {
                    continue;
                }
                let bi = bi as u32;
                let (x0, x1, y0, y1) = Self::cell_range(block.bounds);
                // Clamp pathological huge blocks so they don't blow up grid insertion
                let span_x = (x1 - x0).min(64);
                let span_y = (y1 - y0).min(64);
                for cy in y0..=(y0 + span_y) {
                    for cx in x0..=(x0 + span_x) {
                        cells.entry((cx, cy)).or_default().push((si, bi));
                    }
                }
            }
        }
        Self { cells }
    }

    fn query_point(&self, at: Pos2) -> Option<&[(u32, u32)]> {
        let cx = (at.x / SPATIAL_CELL_SIZE).floor() as i32;
        let cy = (at.y / SPATIAL_CELL_SIZE).floor() as i32;
        self.cells.get(&(cx, cy)).map(Vec::as_slice)
    }
}

#[derive(Default)]
pub(crate) struct Layout {
    pub(crate) visibility: std::cell::RefCell<crate::render::VisibilityCache>,
    pub scripts: Vec<Script>,
    /// Back-to-front paint and hit-test order as indices into `scripts`.
    pub(crate) draw_order: Vec<usize>,
    pub bounds: Option<Rect>,
    pub(crate) block_index: FxHashMap<Id, (usize, usize)>,
    solid: std::cell::RefCell<Arc<SolidBatch>>,
    /// Identity shared by every [`SolidBatch`] this layout builds.
    solid_lineage: Arc<()>,
    /// The part of the workspace `solid` holds; `None` until [`Layout::cover`] first runs.
    window: std::cell::Cell<Option<Rect>>,
    /// Whether chunks inside the current window are still waiting for their margin prefetch.
    cover_pending: std::cell::Cell<bool>,
    /// Set when blocks moved and the covered chunk set must be checked again.
    cover_dirty: std::cell::Cell<bool>,
    flatten: Flatten,
    /// Drag insertion marker: this block paints as one flat fill.
    marker: Option<(Id, Color32)>,
    pub(crate) text: Arc<TextScene>,
    pub(crate) fallback_images: Vec<ImageInstance>,
    spatial: SpatialGrid,
    deferred: Option<DeferredState>,
}

/// Spare vertex/index storage moved from one [`SolidBatch`] to the next.
///
/// The lengths are always zero; only the already-allocated capacity is valuable. Keeping the
/// allocation live across a layout rebuild both avoids a fresh large allocation and keeps small
/// layout structures from fragmenting the contiguous space the next bake needs.
pub(crate) struct SolidAllocation {
    vertices: Vec<SolidVertex>,
    indices: Vec<u32>,
}

/// Transient path fills, kept in the original draw order and reused while the scene is unchanged.
pub(crate) type PathFills = Arc<[(Range<usize>, Color32)]>;

pub(crate) struct TintedSolid {
    source: Weak<()>,
    revision: u64,
    running: BTreeSet<Id>,
    flash: Option<Id>,
    fills: Option<PathFills>,
}

impl TintedSolid {
    pub(crate) fn resolve(
        cached: &mut Option<Self>,
        layout: &Layout,
        running: &BTreeSet<Id>,
        flash: Option<&str>,
    ) -> Option<PathFills> {
        if running.is_empty() && flash.is_none() {
            *cached = None;
            return None;
        }
        let solid = layout.solid();
        let source = Arc::downgrade(&solid.identity);
        if let Some(previous) = cached.as_ref()
            && Weak::ptr_eq(&previous.source, &source)
            && previous.revision == solid.revision
            && &previous.running == running
            && previous.flash.as_deref() == flash
        {
            return previous.fills.clone();
        }
        let fills: PathFills = running
            .iter()
            .map(String::as_str)
            .filter(|id| Some(*id) != flash)
            .chain(flash)
            .filter_map(|id| {
                let block = layout.block(id)?;
                let fill = if Some(id) == flash {
                    Color32::from_rgb(0xff, 0xff, 0x80) // find-bar/blockly/BlockFlasher.js:27
                } else {
                    block.measure.colors[1] // scratch-blocks core/block_svg.js:225–228 and block_render_svg_vertical.js:525–531
                };
                let at = *layout.block_index.get(id)?;
                Some((solid.path_vertices(at), fill))
            })
            .collect();
        let fills = (!fills.is_empty()).then_some(fills);
        *cached = Some(Self {
            source,
            revision: solid.revision,
            running: running.clone(),
            flash: flash.map(str::to_owned),
            fills: fills.clone(),
        });
        fills
    }
}

pub(crate) fn tint_vertices(vertices: &mut [SolidVertex], fill: Color32) {
    for vertex in vertices {
        if matches!(vertex.extrude[0], 0.0 | AA_FILL_INSET | AA_FILL_FRINGE) {
            vertex.color = fill.to_array();
        }
    }
}

/// egui context key the editor publishes the current `zoom × pixels_per_point` under
/// (`Editor::show`, see [`geometry::Flatten`]).
pub(crate) const FLATTEN_KEY: &str = "rw_blocks_flatten_px_per_point";

/// Set the on-screen scale workspace outlines are flattened for this frame.
pub(crate) fn set_context_flatten(ctx: &Context, zoom: f32, pixels_per_point: f32) {
    ctx.data_mut(|d| {
        d.insert_temp(
            egui::Id::new(FLATTEN_KEY),
            Flatten::new(zoom, pixels_per_point),
        )
    });
}

/// The flattening scale to bake curves for: the value published by the editor, or the canonical
/// default zoom at DPR 1 for offscreen callers (tests, native previews).
pub(crate) fn context_flatten(ctx: &Context) -> Flatten {
    ctx.data(|d| d.get_temp::<Flatten>(egui::Id::new(FLATTEN_KEY)))
        .unwrap_or(Flatten::CANONICAL)
}

struct BuildCaches {
    string_ids: FxHashMap<String, u32>,
    width_cache: WidthCache,
    row_cache: RowCache,
    block_color_cache: FxHashMap<usize, [Color32; 3]>,
    static_measure_cache: FxHashMap<String, Arc<Measure>>,
    row_measure_cache: FxHashMap<u64, RowEntry>,
    stroke_cache: FxHashMap<(usize, [u8; 4]), Arc<Measure>>,
}

impl Default for BuildCaches {
    fn default() -> Self {
        Self {
            string_ids: FxHashMap::default(),
            width_cache: WidthCache::default(),
            row_cache: RowCache::default(),
            block_color_cache: FxHashMap::default(),
            static_measure_cache: FxHashMap::default(),
            row_measure_cache: FxHashMap::default(),
            stroke_cache: FxHashMap::default(),
        }
    }
}

struct DeferredState {
    pending: Vec<usize>,
    caches: BuildCaches,
    appearance: Option<StackAppearance>,
    text_style: TextStyle,
    square_inputs: [bool; 3],
    rtl: bool,
    debugger_blocks: bool,
}

struct ScriptBuildParams<'a, C> {
    ctx: &'a Context,
    workspace: &'a Workspace,
    definitions: &'a Definitions,
    palette: Palette,
    appearance: Option<StackAppearance>,
    choices: &'a C,
    marker: Option<(&'a str, f32)>,
    flatten: Flatten,
    settings: Option<&'a rw_addons::SettingsStore>,
    debugger_blocks: bool,
    text_style: TextStyle,
    square_inputs: [bool; 3],
    rtl: bool,
}

fn now_ms() -> f64 {
    #[cfg(target_arch = "wasm32")]
    {
        js_sys::Date::now()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0.0, |duration| duration.as_secs_f64() * 1000.0)
    }
}

fn rect_distance_sq(rect: Rect, view: Rect) -> f32 {
    if !rect.is_positive() {
        return f32::INFINITY;
    }
    let dx = (view.min.x - rect.max.x)
        .max(rect.min.x - view.max.x)
        .max(0.0);
    let dy = (view.min.y - rect.max.y)
        .max(rect.min.y - view.max.y)
        .max(0.0);
    dx * dx + dy * dy
}

fn script_placeholder_order<'a>(workspace: &'a Workspace, root: &'a str) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut seen: FxHashSet<&'a str> = FxHashSet::default();
    let mut stack: Vec<&'a str> = vec![root];
    while let Some(id) = stack.pop() {
        if !seen.insert(id) {
            continue;
        }
        let Some(block) = workspace.blocks.get(id) else {
            continue;
        };
        out.push(id);
        if let Some(next) = block.next.as_deref() {
            stack.push(next);
        }
        for child in block
            .inputs
            .values()
            .filter_map(|input| input.visible())
            .rev()
        {
            stack.push(child.as_str());
        }
    }
    out
}

fn push_script_text_ranges(text_scene: &mut TextScene, script: &Script, run_range: Range<usize>) {
    text_scene.script_run_ranges.push(run_range);
    text_scene
        .chunk_run_ranges
        .push(script.chunks.iter().map(|chunk| chunk.runs.clone()).collect());
    text_scene
        .block_run_ranges
        .push(script.blocks.iter().map(|block| block.run_range.clone()).collect());
    text_scene
        .chunk_block_ranges
        .push(script.chunks.iter().map(|chunk| chunk.blocks.clone()).collect());
}

fn set_script_text_ranges(
    text_scene: &mut TextScene,
    idx: usize,
    script: &Script,
    run_range: Range<usize>,
) {
    text_scene.script_run_ranges[idx] = run_range;
    text_scene.chunk_run_ranges[idx] = script.chunks.iter().map(|chunk| chunk.runs.clone()).collect();
    text_scene.block_run_ranges[idx] = script
        .blocks
        .iter()
        .map(|block| block.run_range.clone())
        .collect();
    text_scene.chunk_block_ranges[idx] =
        script.chunks.iter().map(|chunk| chunk.blocks.clone()).collect();
}

#[allow(clippy::too_many_arguments)]
fn build_script<C: Fn(&Block, &Arg) -> Vec<(String, String)>>(
    params: &ScriptBuildParams<'_, C>,
    caches: &mut BuildCaches,
    script_idx: usize,
    text_scene: &mut TextScene,
    fallback_images: &mut Vec<ImageInstance>,
    block_index: &mut FxHashMap<Id, (usize, usize)>,
    root: &str,
) -> Option<(Script, Range<usize>)> {
    let ctx = params.ctx;
    let workspace = params.workspace;
    let definitions = params.definitions;
    let palette = params.palette;
    let marker = params.marker;
    let text_style = params.text_style;
    let square_inputs = params.square_inputs;
    let rtl = params.rtl;
    let debugger_blocks = params.debugger_blocks;
    let flatten = params.flatten;
    let default_def = Definition::default();
    let mut measures: FxHashMap<&str, Arc<Measure>> =
        FxHashMap::with_capacity_and_hasher(workspace.blocks.len().min(1024), Default::default());
    let mut visiting: FxHashSet<&str> = FxHashSet::default();
    let mut chain: FxHashMap<&str, StackMetrics> = FxHashMap::default();
    let mut pending: Vec<(&str, bool)> = vec![(root, false)];
    while let Some((id, ready)) = pending.pop() {
        if measures.contains_key(id) {
            visiting.remove(id);
            continue;
        }
        let Some(block) = workspace.blocks.get(id) else {
            visiting.remove(id);
            continue;
        };
        if ready {
            visiting.remove(id);
            let home = definition(definitions, &block.opcode).unwrap_or(&default_def);
            let static_key = static_reporter_key(block, home, definitions);
            let cached = static_key
                .as_ref()
                .and_then(|key| caches.static_measure_cache.get(key).cloned());
            let mut measure = match cached {
                Some(measure) => measure,
                None => {
                    let mut shared = None;
                    let mut row_hash = 0u64;
                    let def_ptr = std::ptr::from_ref(home) as usize;
                    if static_key.is_none() && block.mutation.is_none() {
                        row_hash = row_key_hash(block, def_ptr, &measures, &chain);
                        if let Some(entry) = caches.row_measure_cache.get(&row_hash)
                            && entry.sig.matches(block, def_ptr, &measures, &chain)
                        {
                            let mut cloned = (*entry.template).clone();
                            let mut children_ok = true;
                            let mut children =
                                Vec::with_capacity(entry.child_names.len());
                            for (name, (_, offset)) in
                                entry.child_names.iter().zip(&entry.template.children)
                            {
                                let Some(name) = name else {
                                    children_ok = false;
                                    break;
                                };
                                let Some(child) = block
                                    .inputs
                                    .get(name)
                                    .and_then(|input| input.visible())
                                else {
                                    children_ok = false;
                                    break;
                                };
                                children.push((child.clone(), *offset));
                            }
                            if children_ok {
                                cloned.children = children;
                                for port in &mut cloned.ports {
                                    match &mut port.socket {
                                        Socket::Next(parent)
                                        | Socket::Input(parent, _) => {
                                            parent.clear();
                                            parent.push_str(id);
                                        }
                                    }
                                }
                                shared = Some(Arc::new(cloned));
                            }
                        }
                    }
                    let measure = match shared {
                        Some(measure) => measure,
                        None => {
                            let measure = Arc::new(Measure::new(
                                ctx,
                                id,
                                block,
                                home,
                                workspace,
                                definitions,
                                palette,
                                params.settings,
                                text_style,
                                &measures,
                                &chain,
                                &mut caches.width_cache,
                                &mut caches.row_cache,
                                &mut caches.block_color_cache,
                                params.choices,
                                square_inputs,
                                rtl,
                                debugger_blocks,
                                flatten,
                            ));
                            if let Some(key) = static_key {
                                caches.static_measure_cache.insert(key, measure.clone());
                            } else if block.mutation.is_none() {
                                let child_names = measure
                                    .children
                                    .iter()
                                    .map(|(child_id, _)| {
                                        block
                                            .inputs
                                            .iter()
                                            .find(|(_, input)| {
                                                input.visible().is_some_and(|visible| {
                                                    visible == child_id
                                                })
                                            })
                                            .map(|(name, _)| name.clone())
                                    })
                                    .collect();
                                caches.row_measure_cache.insert(
                                    row_hash,
                                    RowEntry {
                                        sig: row_sig(block, def_ptr, &measures, &chain),
                                        template: Arc::clone(&measure),
                                        child_names,
                                    },
                                );
                            }
                            measure
                        }
                    };
                    measure
                }
            };
            if let Some((marker_id, width)) = marker
                && id == marker_id
            {
                let measure = Arc::make_mut(&mut measure);
                measure.outline.size.x = measure.outline.size.x.max(width);
                measure.stack_width = measure.stack_width.max(width);
                measure.decorations.clear();
                measure.empty.clear();
            }
            let metrics = if let Some(next) = block.next.as_deref()
                && let Some(next_metrics) = chain.get(next)
            {
                StackMetrics {
                    height: measure.outline.size.y + next_metrics.height,
                    width: measure.stack_width.max(next_metrics.width),
                    tail_has_next: next_metrics.tail_has_next,
                }
            } else {
                StackMetrics {
                    height: measure.stack_height,
                    width: measure.stack_width,
                    tail_has_next: measure.tail_has_next,
                }
            };
            chain.insert(id, metrics);
            measures.insert(id, measure);
            continue;
        }
        if !visiting.insert(id) {
            continue;
        }
        pending.push((id, true));
        pending.extend(
            block
                .inputs
                .values()
                .filter_map(|i| i.visible())
                .chain(block.next.iter())
                .filter(|child| {
                    !measures.contains_key(child.as_str())
                        && !visiting.contains(child.as_str())
                })
                .map(|id| (id.as_str(), false)),
        );
    }
    let root_block = workspace.blocks.get(root)?;
    let appearance = params.appearance.unwrap_or_else(|| {
        if root_block.shape(definitions) == Shape::Hat
            || root_block.opcode == "procedures_definition"
        {
            StackAppearance::Script
        } else {
            StackAppearance::Orphan
        }
    });
    let opacity = params
        .settings
        .map_or(1.0, |settings| settings.block_opacity(appearance));
    let zebra = params.settings.filter(|settings| {
        settings.enabled("zebra-striping") && appearance != StackAppearance::Flyout
    });

    let t_start = text_scene.runs.len();
    let img_start = fallback_images.len();
    let mut script = Script {
        opacity,
        root: root.to_owned(),
        blocks: Vec::new(),
        bounds: Rect::NOTHING,
        image_range: img_start..img_start,
        chunks: Vec::new(),
    };

    let mut placed_ids: FxHashSet<&str> = FxHashSet::default();
    type PlaceEntry<'a> = (&'a str, Pos2, Option<Color32>, Option<(Color32, usize)>);
    let mut place_stack: Vec<PlaceEntry<'_>> =
        vec![(root, root_block.at, None, None)];
    while let Some((id, at, parent_tertiary, surround)) = place_stack.pop() {
        if !placed_ids.insert(id) {
            continue;
        }
        let Some(measure) = measures.get(id) else {
            continue;
        };
        let Some(block) = workspace.blocks.get(id) else {
            continue;
        };
        let original = measure.colors[0];
        let depth = surround.map_or(0, |(color, depth)| {
            if block.shadow || block.opcode == "procedures_prototype" {
                depth
            } else if color == original {
                depth + 1
            } else {
                0
            }
        });
        let mut visual = Arc::clone(measure);
        let mut zebra_shaded = false;
        if let Some(settings) = zebra.filter(|_| depth % 2 != 0) {
            zebra_shaded = true;
            let visual = Arc::make_mut(&mut visual);
            let shade = |color| settings.zebra_color(color, depth);
            visual.colors = visual.colors.map(shade);
            visual.quaternary = shade(visual.quaternary);
            visual.empty_color = shade(visual.empty_color);
            // The CSS `filter` reaches each input's whole field group
            // (`zebra-striping/userscript.js:28-41`): the dropdown chevron and box take
            // the same `brightness() saturate()` transform as the block path. Block label
            // text (`FieldLabel`) is not a `fieldGroup_` and stays crisp white.
            visual.arrow_color = shade(visual.arrow_color);
            for decoration in &mut visual.decorations {
                match decoration {
                    Visual::Separator { color, .. } => *color = shade(*color),
                    Visual::Matrix { off, .. } => *off = shade(*off),
                    Visual::DropdownBox { fill, border, .. } => {
                        *fill = shade(*fill);
                        *border = shade(*border);
                    }
                    Visual::Text {
                        color,
                        field_group: true,
                        ..
                    } => *color = shade(*color),
                    // Labels (`FieldLabel`) have no fieldGroup_ and keep their text colour.
                    Visual::Text { .. } => {}
                    // Multi-colour SVG field icons (green flag, rotate arrows) are left
                    // untinted; a single brightness/saturate on their fill would not match
                    // the CSS filter's per-pixel result.
                    Visual::Image { .. } => {}
                }
            }
        }
        let stroke = if block.opcode == "colour_picker" {
            palette.get("colourPickerStroke")
        } else if renders_as_shadow(block) {
            parent_tertiary.unwrap_or(visual.colors[2])
        } else {
            visual.colors[2]
        };
        if visual.colors[2] != stroke {
            if zebra_shaded {
                Arc::make_mut(&mut visual).colors[2] = stroke;
            } else {
                let key = (Arc::as_ptr(measure) as usize, stroke.to_array());
                if let Some(cached) = caches.stroke_cache.get(&key) {
                    visual = Arc::clone(cached);
                } else {
                    Arc::make_mut(&mut visual).colors[2] = stroke;
                    caches.stroke_cache.insert(key, Arc::clone(&visual));
                }
            }
        }
        // `Block.getColourTertiary()` (scratch-blocks core/block.js:799-806). A shadow block's
        // tertiary is overwritten with its parent's when it connects
        // (`core/block_svg.js:338-346`), which is what `updateColour` then strokes it with
        // (`core/block_render_svg_vertical.js:503-511`); a shadow colour picker still keeps
        // that tertiary even though it paints with `colourPickerStroke` (`:512-519`).
        let tertiary = if renders_as_shadow(block) {
            parent_tertiary.unwrap_or(measure.colors[2])
        } else {
            measure.colors[2]
        };
        let bounds = measure.outline.bounds().translate(at.to_vec2());
        let block_t_start = text_scene.runs.len();
        let block_img_start = fallback_images.len();
        let mut item = PlacedBlock {
            id: id.to_owned(),
            at,
            bounds,
            ink: bounds.expand(CULL_MARGIN).union(measure.ink_bounds(at)),
            run_range: block_t_start..block_t_start,
            image_range: block_img_start..block_img_start,
            measure: visual,
            tertiary,
        };
        script.bounds = script.bounds.union(item.bounds);
        let visual = &item.measure;
        // Collect deduplicated world-space text runs and the images egui paints. Solid shapes
        // are baked by `cover`.
        for decoration in &visual.decorations {
            match decoration {
                Visual::Text {
                    text,
                    at: local_at,
                    size,
                    color,
                    direction,
                    field_group: _,
                } => {
                    if !text.is_empty() {
                        let string_id = if let Some(&sid) = caches.string_ids.get(text.as_str()) {
                            sid
                        } else {
                            let sid = text_scene.unique_strings.len() as u32;
                            text_scene.unique_strings.push(text.clone());
                            caches.string_ids.insert(text.clone(), sid);
                            sid
                        };
                        text_scene.runs.push(TextRun {
                            string_id,
                            world_pos: *local_at + at.to_vec2(),
                            world_size: *size,
                            world_advance: cached_width(
                                ctx,
                                text,
                                text_style.direction(*direction),
                                &mut caches.width_cache,
                            ),
                            color: *color,
                            direction: *direction,
                        });
                    }
                }
                Visual::Separator { .. }
                | Visual::DropdownBox { .. }
                | Visual::Matrix { .. } => {}
                Visual::Image {
                    source,
                    rect,
                    flip_x,
                } => {
                    if source != "dropdown-arrow.svg" {
                        fallback_images.push(ImageInstance {
                            source: source.clone(),
                            rect: rect.translate(at.to_vec2()),
                            opacity,
                            flip_x: *flip_x,
                        });
                    }
                }
            }
        }
        if let Some(next) = block.next.as_deref()
            && let Some(next_measure) = measures.get(next)
        {
            let next_at = at
                + vec2(
                    if rtl {
                        measure.outline.size.x - next_measure.outline.size.x
                    } else {
                        0.0
                    },
                    measure.outline.size.y,
                );
            place_stack.push((next, next_at, Some(tertiary), surround));
        }
        place_stack.extend(measure.children.iter().rev().map(|(child, offset)| {
            let surround = Some((original, depth));
            (child.as_str(), at + *offset, Some(tertiary), surround)
        }));
        item.run_range = block_t_start..text_scene.runs.len();
        item.image_range = block_img_start..fallback_images.len();
        block_index.insert(item.id.clone(), (script_idx, script.blocks.len()));
        script.blocks.push(item);
    }
    let t_end = text_scene.runs.len();
    script.image_range = img_start..fallback_images.len();
    script.chunks = build_chunks(&script, t_start);
    Some((script, t_start..t_end))
}

impl Layout {
    pub fn build(
        ctx: &Context,
        workspace: &Workspace,
        definitions: &Definitions,
        palette: Palette,
        appearance: Option<StackAppearance>,
        choices: impl Fn(&Block, &Arg) -> Vec<(String, String)>,
    ) -> Self {
        Self::build_with_marker(ctx, workspace, definitions, palette, appearance, choices, None)
    }

    pub fn build_with_marker(
        ctx: &Context,
        workspace: &Workspace,
        definitions: &Definitions,
        palette: Palette,
        appearance: Option<StackAppearance>,
        choices: impl Fn(&Block, &Arg) -> Vec<(String, String)>,
        marker: Option<(&str, f32)>,
    ) -> Self {
        Self::build_with_flatten(
            ctx,
            workspace,
            definitions,
            palette,
            appearance,
            choices,
            marker,
            context_flatten(ctx),
        )
    }

    /// Bake the outline curves for an explicit on-screen scale.
    ///
    /// The workspace stores `zoom × ppp` in context data (`Editor::show`); callers that layout for
    /// a fixed scale — the flyout always renders at `BLOCKS_DEFAULT_SCALE`
    /// (`scratch-gui/src/lib/layout-constants.js:39`) — pass their own [`Flatten`].
    #[allow(clippy::too_many_arguments)]
    pub fn build_with_flatten(
        ctx: &Context,
        workspace: &Workspace,
        definitions: &Definitions,
        palette: Palette,
        appearance: Option<StackAppearance>,
        choices: impl Fn(&Block, &Arg) -> Vec<(String, String)>,
        marker: Option<(&str, f32)>,
        flatten: Flatten,
    ) -> Self {
        #[cfg(test)]
        crate::LAYOUT_BUILDS.with(|count| count.set(count.get() + 1));
        let block_count = workspace.blocks.len();
        let settings = rw_addons::Addons::settings_for(ctx);
        // Read the debugger-block patch flag once per layout build (`api.js:509-534`).
        let debugger_blocks = rw_addons::debugger::addon_blocks_active(ctx);
        let text_style = block_text_style(settings.as_deref(), FIELD_TEXT_FONT_SIZE);
        let shadow_text = settings.as_deref().is_some_and(|settings| {
            settings.enabled("custom-block-text")
                && settings.bool_setting("custom-block-text", "shadow")
        });
        let square_theme = settings
            .as_deref()
            .filter(|settings| settings.enabled("editor-square-inputs"));
        let square_inputs = [
            square_theme.is_some_and(|s| s.bool_setting("editor-square-inputs", "text")),
            square_theme.is_some_and(|s| s.bool_setting("editor-square-inputs", "number")),
            square_theme.is_some_and(|s| s.bool_setting("editor-square-inputs", "color")),
        ];
        let rtl = rw_i18n::is_rtl();

        let solid_lineage = Arc::new(());
        let mut result = Self {
            visibility: Default::default(),
            scripts: Vec::with_capacity(workspace.roots.len()),
            draw_order: Vec::with_capacity(workspace.roots.len()),
            bounds: None,
            block_index: FxHashMap::with_capacity_and_hasher(block_count, Default::default()),
            solid: std::cell::RefCell::new(Arc::new(SolidBatch::new(solid_lineage.clone()))),
            solid_lineage,
            window: Default::default(),
            cover_pending: Default::default(),
            cover_dirty: Default::default(),
            flatten,
            marker: marker.map(|(id, _)| (id.to_owned(), palette.insertion_marker())),
            text: Arc::new(TextScene::default()),
            fallback_images: Vec::new(),
            spatial: SpatialGrid::default(),
            deferred: None,
        };
        let mut text_scene = TextScene {
            unique_strings: Vec::with_capacity(256),
            runs: Vec::with_capacity(block_count * 2),
            script_run_ranges: Vec::with_capacity(workspace.roots.len()),
            chunk_run_ranges: Vec::with_capacity(workspace.roots.len()),
            block_run_ranges: Vec::new(),
            chunk_block_ranges: Vec::new(),
            weight: text_style.weight,
            shadow: shadow_text,
            revision: 0,
            translated_scripts: Vec::new(),
        };
        let mut caches = BuildCaches::default();
        let params = ScriptBuildParams {
            ctx,
            workspace,
            definitions,
            palette,
            appearance,
            choices: &choices,
            marker,
            flatten,
            settings: settings.as_deref(),
            debugger_blocks,
            text_style,
            square_inputs,
            rtl,
        };
        for root in &workspace.roots {
            let script_idx = result.scripts.len();
            let Some((script, run_range)) = build_script(
                &params,
                &mut caches,
                script_idx,
                &mut text_scene,
                &mut result.fallback_images,
                &mut result.block_index,
                root,
            ) else {
                continue;
            };
            result.bounds = Some(
                result
                    .bounds
                    .map_or(script.bounds, |bounds| bounds.union(script.bounds)),
            );
            push_script_text_ranges(&mut text_scene, &script, run_range);
            result.scripts.push(script);
        }
        result.text = Arc::new(text_scene);
        result.draw_order = (0..result.scripts.len()).collect();
        result.spatial = SpatialGrid::build(&result.scripts, &result.draw_order);
        result
    }

    /// Like [`Layout::build_with_flatten`], but lays out only the scripts near `viewport` first
    /// and leaves the rest as lightweight placeholders. [`Layout::advance_deferred`] fills them in
    /// over later frames; until then search, comments, the accessibility tree and hit-testing
    /// still see every script (scripts with comments are never deferred).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn build_with_flatten_deferred(
        ctx: &Context,
        workspace: &Workspace,
        definitions: &Definitions,
        palette: Palette,
        appearance: Option<StackAppearance>,
        choices: impl Fn(&Block, &Arg) -> Vec<(String, String)>,
        marker: Option<(&str, f32)>,
        flatten: Flatten,
        viewport: Rect,
    ) -> Self {
        if workspace.blocks.len() <= WHOLE_GEOMETRY_BLOCKS || marker.is_some() {
            return Self::build_with_flatten(
                ctx,
                workspace,
                definitions,
                palette,
                appearance,
                choices,
                marker,
                flatten,
            );
        }
        #[cfg(test)]
        crate::LAYOUT_BUILDS.with(|count| count.set(count.get() + 1));
        let block_count = workspace.blocks.len();
        let settings = rw_addons::Addons::settings_for(ctx);
        let debugger_blocks = rw_addons::debugger::addon_blocks_active(ctx);
        let text_style = block_text_style(settings.as_deref(), FIELD_TEXT_FONT_SIZE);
        let shadow_text = settings.as_deref().is_some_and(|settings| {
            settings.enabled("custom-block-text")
                && settings.bool_setting("custom-block-text", "shadow")
        });
        let square_theme = settings
            .as_deref()
            .filter(|settings| settings.enabled("editor-square-inputs"));
        let square_inputs = [
            square_theme.is_some_and(|s| s.bool_setting("editor-square-inputs", "text")),
            square_theme.is_some_and(|s| s.bool_setting("editor-square-inputs", "number")),
            square_theme.is_some_and(|s| s.bool_setting("editor-square-inputs", "color")),
        ];
        let rtl = rw_i18n::is_rtl();
        let solid_lineage = Arc::new(());
        let mut result = Self {
            visibility: Default::default(),
            scripts: Vec::with_capacity(workspace.roots.len()),
            draw_order: Vec::with_capacity(workspace.roots.len()),
            bounds: None,
            block_index: FxHashMap::with_capacity_and_hasher(block_count, Default::default()),
            solid: std::cell::RefCell::new(Arc::new(SolidBatch::new(solid_lineage.clone()))),
            solid_lineage,
            window: Default::default(),
            cover_pending: Default::default(),
            cover_dirty: Default::default(),
            flatten,
            marker: None,
            text: Arc::new(TextScene::default()),
            fallback_images: Vec::new(),
            spatial: SpatialGrid::default(),
            deferred: None,
        };
        let mut text_scene = TextScene {
            unique_strings: Vec::with_capacity(256),
            runs: Vec::with_capacity(block_count * 2),
            script_run_ranges: Vec::with_capacity(workspace.roots.len()),
            chunk_run_ranges: Vec::with_capacity(workspace.roots.len()),
            block_run_ranges: Vec::new(),
            chunk_block_ranges: Vec::new(),
            weight: text_style.weight,
            shadow: shadow_text,
            revision: 0,
            translated_scripts: Vec::new(),
        };
        let mut state = DeferredState {
            pending: Vec::new(),
            caches: BuildCaches::default(),
            appearance,
            text_style,
            square_inputs,
            rtl,
            debugger_blocks,
        };
        let params = ScriptBuildParams {
            ctx,
            workspace,
            definitions,
            palette,
            appearance,
            choices: &choices,
            marker: None,
            flatten,
            settings: settings.as_deref(),
            debugger_blocks,
            text_style,
            square_inputs,
            rtl,
        };
        // Scripts carrying comments are always laid out immediately so their bubbles keep their
        // anchor and tertiary colour even before the deferred work catches up.
        let mut parents: FxHashMap<&str, &str> =
            FxHashMap::with_capacity_and_hasher(block_count, Default::default());
        for (id, block) in &workspace.blocks {
            if let Some(next) = &block.next {
                parents.insert(next.as_str(), id.as_str());
            }
            for input in block.inputs.values() {
                for child in input.active.iter().chain(input.shadow.iter()) {
                    parents.insert(child.as_str(), id.as_str());
                }
            }
        }
        let mut commented_roots: FxHashSet<&str> = FxHashSet::default();
        for comment in workspace.comments.values() {
            let Some(block) = &comment.block else {
                continue;
            };
            let mut root = block.as_str();
            let mut guard = 0usize;
            while let Some(&parent) = parents.get(root) {
                root = parent;
                guard += 1;
                if guard > block_count {
                    break;
                }
            }
            commented_roots.insert(root);
        }
        let placeholder_measure = Arc::new(Measure {
            outline: Outline::default(),
            cat_flick_outlines: None,
            colors: [Color32::TRANSPARENT; 3],
            quaternary: Color32::TRANSPARENT,
            arrow_color: Color32::TRANSPARENT,
            empty_color: Color32::TRANSPARENT,
            decorations: Vec::new(),
            fields: Vec::new(),
            ports: Vec::new(),
            children: Vec::new(),
            empty: Vec::new(),
            stack_height: 0.0,
            stack_width: 0.0,
            tail_has_next: false,
        });
        let near = viewport.expand(200.0);
        for root in &workspace.roots {
            let Some(root_block) = workspace.blocks.get(root) else {
                continue;
            };
            let order = script_placeholder_order(workspace, root);
            let rows = order
                .iter()
                .filter(|id| {
                    workspace
                        .blocks
                        .get(**id)
                        .is_some_and(|block| !block.shadow)
                })
                .count()
                .max(1);
            let estimated = Rect::from_min_size(
                root_block.at,
                vec2(240.0, rows as f32 * 48.0),
            );
            let immediate =
                commented_roots.contains(root.as_str()) || estimated.intersects(near);
            let script_idx = result.scripts.len();
            if immediate {
                if let Some((script, run_range)) = build_script(
                    &params,
                    &mut state.caches,
                    script_idx,
                    &mut text_scene,
                    &mut result.fallback_images,
                    &mut result.block_index,
                    root,
                ) {
                    result.bounds = Some(
                        result
                            .bounds
                            .map_or(script.bounds, |bounds| bounds.union(script.bounds)),
                    );
                    push_script_text_ranges(&mut text_scene, &script, run_range);
                    result.scripts.push(script);
                }
                continue;
            }
            let appearance = appearance.unwrap_or_else(|| {
                if root_block.shape(definitions) == Shape::Hat
                    || root_block.opcode == "procedures_definition"
                {
                    StackAppearance::Script
                } else {
                    StackAppearance::Orphan
                }
            });
            let opacity = settings
                .as_deref()
                .map_or(1.0, |settings| settings.block_opacity(appearance));
            let mut script = Script {
                opacity,
                root: root.clone(),
                blocks: Vec::with_capacity(order.len()),
                bounds: estimated,
                image_range: 0..0,
                chunks: Vec::new(),
            };
            for id in order {
                let Some(block) = workspace.blocks.get(id) else {
                    continue;
                };
                let at = if id == root.as_str() {
                    block.at
                } else {
                    Pos2::ZERO
                };
                let item = PlacedBlock {
                    id: id.to_owned(),
                    at,
                    bounds: Rect::NOTHING,
                    ink: Rect::NOTHING,
                    run_range: 0..0,
                    image_range: 0..0,
                    measure: Arc::clone(&placeholder_measure),
                    tertiary: Color32::TRANSPARENT,
                };
                result
                    .block_index
                    .insert(item.id.clone(), (script_idx, script.blocks.len()));
                script.blocks.push(item);
            }
            result.bounds = Some(
                result
                    .bounds
                    .map_or(script.bounds, |bounds| bounds.union(script.bounds)),
            );
            push_script_text_ranges(&mut text_scene, &script, 0..0);
            result.scripts.push(script);
            state.pending.push(script_idx);
        }
        result.text = Arc::new(text_scene);
        result.draw_order = (0..result.scripts.len()).collect();
        result.spatial = SpatialGrid::build(&result.scripts, &result.draw_order);
        result.deferred = Some(state);
        result
    }

    pub(crate) fn deferred_pending(&self) -> bool {
        self.deferred
            .as_ref()
            .is_some_and(|state| !state.pending.is_empty())
    }

    /// Materialize deferred scripts, nearest to `viewport` first, within a soft time budget.
    /// Always materializes at least one script; a non-positive budget materializes all of them.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn advance_deferred(
        &mut self,
        ctx: &Context,
        workspace: &Workspace,
        definitions: &Definitions,
        palette: Palette,
        settings: Option<&rw_addons::SettingsStore>,
        viewport: Rect,
        budget_ms: f32,
        choices: impl Fn(&Block, &Arg) -> Vec<(String, String)>,
    ) -> bool {
        let mut state = match self.deferred.take() {
            Some(state) => state,
            None => return false,
        };
        if state.pending.is_empty() {
            return false;
        }
        let start = now_ms();
        let mut materialized = false;
        let mut text_arc = std::mem::replace(&mut self.text, Arc::new(TextScene::default()));
        loop {
            if state.pending.is_empty() {
                break;
            }
            if materialized && budget_ms > 0.0 && now_ms() - start >= f64::from(budget_ms) {
                break;
            }
            let mut best_pos = 0usize;
            let mut best_distance = f32::INFINITY;
            for (pos, &si) in state.pending.iter().enumerate() {
                let bounds = self
                    .scripts
                    .get(si)
                    .map_or(Rect::NOTHING, |script| script.bounds);
                let distance = rect_distance_sq(bounds, viewport);
                if distance < best_distance {
                    best_distance = distance;
                    best_pos = pos;
                    if distance == 0.0 {
                        break;
                    }
                }
            }
            let si = state.pending.swap_remove(best_pos);
            let Some(old_script) = self.scripts.get(si) else {
                continue;
            };
            let root = old_script.root.clone();
            for block in &old_script.blocks {
                self.block_index.remove(block.id.as_str());
            }
            let params = ScriptBuildParams {
                ctx,
                workspace,
                definitions,
                palette,
                appearance: state.appearance,
                choices: &choices,
                marker: None,
                flatten: self.flatten,
                settings,
                debugger_blocks: state.debugger_blocks,
                text_style: state.text_style,
                square_inputs: state.square_inputs,
                rtl: state.rtl,
            };
            let text_scene = Arc::make_mut(&mut text_arc);
            if let Some((script, run_range)) = build_script(
                &params,
                &mut state.caches,
                si,
                text_scene,
                &mut self.fallback_images,
                &mut self.block_index,
                &root,
            ) {
                set_script_text_ranges(text_scene, si, &script, run_range);
                self.scripts[si] = script;
            } else {
                self.scripts[si].bounds = Rect::NOTHING;
                self.scripts[si].blocks.clear();
                self.scripts[si].chunks.clear();
                self.scripts[si].image_range = 0..0;
                set_script_text_ranges(text_scene, si, &self.scripts[si], 0..0);
            }
            materialized = true;
        }
        if materialized {
            let text = Arc::make_mut(&mut text_arc);
            text.revision = text.revision.wrapping_add(1);
            self.bounds = self.scripts.iter().fold(None, |acc: Option<Rect>, script| {
                Some(acc.map_or(script.bounds, |bounds| bounds.union(script.bounds)))
            });
            self.spatial = SpatialGrid::build(&self.scripts, &self.draw_order);
            self.cover_dirty.set(true);
            *self.visibility.borrow_mut() = Default::default();
        }
        self.text = text_arc;
        self.deferred = if state.pending.is_empty() {
            None
        } else {
            Some(state)
        };
        materialized
    }

    /// The geometry [`Layout::cover`] last built.
    pub(crate) fn solid(&self) -> Arc<SolidBatch> {
        Arc::clone(&self.solid.borrow())
    }

    /// Take the solid batch's spare storage for a successor layout, when no paint callback or
    /// cache still shares the batch. Returns `None` while the batch is shared.
    pub(crate) fn take_solid_allocation(&mut self) -> Option<SolidAllocation> {
        let mut solid_guard = self.solid.borrow_mut();
        let solid = Arc::get_mut(&mut solid_guard)?;
        solid.vertices.clear();
        solid.indices.clear();
        Some(SolidAllocation {
            vertices: std::mem::take(&mut solid.vertices),
            indices: std::mem::take(&mut solid.indices),
        })
    }

    /// Reuse spare storage taken from a previous layout. Empty lengths are part of the contract;
    /// only capacity carries over, never stale triangles.
    pub(crate) fn restore_solid_allocation(&mut self, allocation: SolidAllocation) {
        debug_assert!(allocation.vertices.is_empty() && allocation.indices.is_empty());
        let mut solid_guard = self.solid.borrow_mut();
        let Some(solid) = Arc::get_mut(&mut solid_guard) else {
            return;
        };
        if allocation.vertices.capacity() > solid.vertices.capacity() {
            solid.vertices = allocation.vertices;
        }
        if allocation.indices.capacity() > solid.indices.capacity() {
            solid.indices = allocation.indices;
        }
    }

    /// Re-triangulate curves for a new on-screen scale without rebuilding the measured layout.
    ///
    /// `Flatten` only chooses how finely authored arcs are subdivided. Positions, sizes, text,
    /// ports and chunk bounds are independent of it, so a zoom-bucket change can reuse all of
    /// those structures and invalidate only the baked triangles.
    pub(crate) fn set_flatten(&mut self, flatten: Flatten) {
        if self.flatten == flatten {
            return;
        }
        self.flatten = flatten;
        if let Some(state) = &mut self.deferred {
            state.caches.row_measure_cache.clear();
            state.caches.static_measure_cache.clear();
            state.caches.stroke_cache.clear();
        }
        // Row Measures are shared between identical blocks; update each distinct Measure once
        // instead of cloning it for every block that points at it.
        let mut updated: FxHashMap<usize, Arc<Measure>> = FxHashMap::default();
        for script in &mut self.scripts {
            for block in &mut script.blocks {
                let ptr = Arc::as_ptr(&block.measure) as usize;
                let measure = if let Some(existing) = updated.get(&ptr) {
                    Arc::clone(existing)
                } else {
                    let mut measure = (*block.measure).clone();
                    measure.outline.flatten = flatten;
                    if let Some(flicks) = &mut measure.cat_flick_outlines {
                        for outline in flicks {
                            outline.flatten = flatten;
                        }
                    }
                    for (outline, _) in &mut measure.empty {
                        outline.flatten = flatten;
                    }
                    let measure = Arc::new(measure);
                    updated.insert(ptr, Arc::clone(&measure));
                    measure
                };
                block.measure = measure;
            }
        }

        let mut solid_guard = self.solid.borrow_mut();
        if Arc::strong_count(&solid_guard) == 1 {
            Arc::get_mut(&mut solid_guard)
                .expect("unique solid batch")
                .clear_geometry(&self.scripts);
        } else {
            // A paint callback can still hold the previous snapshot for the rest of a frame.
            // Never copy its large buffers just to invalidate them; start empty instead.
            let mut empty = SolidBatch::new(self.solid_lineage.clone());
            empty.ensure_scripts(&self.scripts);
            empty.continue_from(&solid_guard);
            *solid_guard = Arc::new(empty);
        }
        drop(solid_guard);
        if self.block_index.len() <= WHOLE_GEOMETRY_BLOCKS {
            self.window.set(None);
        }
        self.cover_pending.set(true);
        self.cover_dirty.set(true);
        *self.visibility.get_mut() = Default::default();
    }

    /// Whether the margin of the current window is still being prefetched.
    pub(crate) fn cover_pending(&self) -> bool {
        self.cover_pending.get()
    }

    pub(crate) fn is_large(&self) -> bool {
        self.block_index.len() > WHOLE_GEOMETRY_BLOCKS
    }

    /// Make sure [`Layout::solid`] holds everything that shows in `world`.
    ///
    /// Small workspaces are baked whole, once. Larger ones keep chunk geometry at stable offsets:
    /// chunks that leave the window are dropped without moving the others, chunks visible in
    /// `world` are baked immediately, and chunks in the surrounding window margin are filled by
    /// [`Layout::prefetch`] over subsequent frames.
    pub(crate) fn cover(&self, world: Rect) {
        if self.block_index.len() <= WHOLE_GEOMETRY_BLOCKS {
            if self.window.get() == Some(Rect::EVERYTHING) {
                return;
            }
            let mut batch = self.bake(Rect::EVERYTHING);
            let mut solid = self.solid.borrow_mut();
            batch.continue_from(&solid);
            *solid = Arc::new(batch);
            drop(solid);
            self.window.set(Some(Rect::EVERYTHING));
            self.cover_pending.set(false);
            self.cover_dirty.set(false);
            *self.visibility.borrow_mut() = Default::default();
            return;
        }
        let target = crate::render::expand_pack_world(world);
        let dirty = self.cover_dirty.replace(false);
        if !dirty && self.window.get() == Some(target) {
            return;
        }
        let need_prune = {
            let solid_guard = self.solid.borrow();
            let solid = &**solid_guard;
            self.scripts.iter().enumerate().any(|(si, script)| {
                script.chunks.iter().enumerate().any(|(ci, chunk)| {
                    solid.has_chunk(si, ci) && !chunk.ink.intersects(target)
                })
            })
        };
        let initial = self.window.get().is_none();
        // The first cover of a large layout bakes its whole window in one go, like the old
        // viewport bake, so selecting a large sprite does not leave a chain of margin frames.
        let bake_world = if initial { target } else { world };
        let need_visible = {
            let solid_guard = self.solid.borrow();
            let solid = &**solid_guard;
            self.scripts.iter().enumerate().any(|(si, script)| {
                script.chunks.iter().enumerate().any(|(ci, chunk)| {
                    if !chunk.ink.intersects(bake_world) {
                        return false;
                    }
                    if initial {
                        !solid.is_chunk_complete(si, ci)
                    } else {
                        chunk.blocks.clone().any(|block| {
                            script.blocks[block].ink.intersects(world)
                                && !solid.is_block_baked(si, block)
                        })
                    }
                })
            })
        };
        if !need_prune && !need_visible {
            // Chunk contents stay untouched; only the margin target may have moved.
            let pending = {
                let solid_guard = self.solid.borrow();
                let solid = &**solid_guard;
                self.has_missing_chunk(solid, target)
            };
            self.window.set(Some(target));
            self.cover_pending.set(pending);
            return;
        }
        let mut scratch = TriangulateScratch::default();
        {
            let mut solid_guard = self.solid.borrow_mut();
            let solid = Arc::make_mut(&mut *solid_guard);
            solid.ensure_scripts(&self.scripts);
            if need_prune {
                for (si, script) in self.scripts.iter().enumerate() {
                    for (ci, chunk) in script.chunks.iter().enumerate() {
                        if solid.has_chunk(si, ci) && !chunk.ink.intersects(target) {
                            solid.drop_chunk(si, ci, chunk.blocks.clone());
                        }
                    }
                }
            }
            if need_visible {
                for (si, script) in self.scripts.iter().enumerate() {
                    for (ci, chunk) in script.chunks.iter().enumerate() {
                        if !chunk.ink.intersects(bake_world) {
                            continue;
                        }
                        if initial {
                            if !solid.is_chunk_complete(si, ci) {
                                let blocks: Vec<usize> = chunk.blocks.clone().collect();
                                self.bake_chunk_blocks(
                                    solid,
                                    si,
                                    ci,
                                    &blocks,
                                    true,
                                    &mut scratch,
                                    true,
                                );
                            }
                        } else {
                            // A large jump only needs the blocks of each visible chunk that
                            // actually intersect the viewport; the rest of the chunk is left for
                            // the margin prefetch.
                            let blocks: Vec<usize> = chunk
                                .blocks
                                .clone()
                                .filter(|&block| script.blocks[block].ink.intersects(world))
                                .collect();
                            if blocks.is_empty()
                                || (solid.has_chunk(si, ci)
                                    && blocks.iter().all(|&block| solid.is_block_baked(si, block)))
                            {
                                continue;
                            }
                            let complete = blocks.len() == chunk.blocks.len();
                            self.bake_chunk_blocks(
                                solid,
                                si,
                                ci,
                                &blocks,
                                complete,
                                &mut scratch,
                                true,
                            );
                        }
                    }
                }
            }
            self.maybe_compact(solid);
            self.cover_pending
                .set(self.has_missing_chunk(solid, target));
        }
        self.window.set(Some(target));
        *self.visibility.borrow_mut() = Default::default();
    }

    /// Bake at most `budget_blocks` placed blocks of the window margin that are not complete yet.
    ///
    /// Chunks nearest to the viewport are baked first. Callers request another frame while
    /// [`Layout::cover_pending`] is true; once it is false nothing more is scheduled.
    pub(crate) fn prefetch(&self, world: Rect, budget_blocks: usize) {
        if self.block_index.len() <= WHOLE_GEOMETRY_BLOCKS || !self.cover_pending.get() {
            return;
        }
        let target = crate::render::expand_pack_world(world);
        if self.window.get() != Some(target) {
            return;
        }
        let center = world.center();
        let mut missing: Vec<(usize, usize, f32, usize)> = Vec::new();
        {
            let solid_guard = self.solid.borrow();
            let solid = &**solid_guard;
            for (si, script) in self.scripts.iter().enumerate() {
                for (ci, chunk) in script.chunks.iter().enumerate() {
                    if chunk.ink.intersects(target) && !solid.is_chunk_complete(si, ci) {
                        let distance = chunk.bounds.center().distance_sq(center);
                        missing.push((si, ci, distance, chunk.blocks.len()));
                    }
                }
            }
        }
        if missing.is_empty() {
            self.cover_pending.set(false);
            return;
        }
        missing.sort_by(|a, b| a.2.total_cmp(&b.2));
        let mut scratch = TriangulateScratch::default();
        let mut work: Vec<(usize, usize)> = Vec::new();
        let mut spent = 0usize;
        for &(si, ci, _, blocks) in &missing {
            if spent > 0 && spent + blocks > budget_blocks {
                continue;
            }
            work.push((si, ci));
            spent += blocks;
        }
        {
            let mut solid_guard = self.solid.borrow_mut();
            let solid = Arc::make_mut(&mut *solid_guard);
            solid.ensure_scripts(&self.scripts);
            for (si, ci) in work {
                let blocks: Vec<usize> = self.scripts[si].chunks[ci].blocks.clone().collect();
                self.bake_chunk_blocks(solid, si, ci, &blocks, true, &mut scratch, true);
            }
            self.maybe_compact(solid);
            self.cover_pending.set(self.has_missing_chunk(solid, target));
        }
        *self.visibility.borrow_mut() = Default::default();
    }

    fn has_missing_chunk(&self, solid: &SolidBatch, window: Rect) -> bool {
        self.scripts.iter().enumerate().any(|(si, script)| {
            script.chunks.iter().enumerate().any(|(ci, chunk)| {
                chunk.ink.intersects(window) && !solid.is_chunk_complete(si, ci)
            })
        })
    }

    fn bake(&self, window: Rect) -> SolidBatch {
        let mut solid = SolidBatch::new(self.solid_lineage.clone());
        solid.ensure_scripts(&self.scripts);
        let mut scratch = TriangulateScratch::default();
        for (si, script) in self.scripts.iter().enumerate() {
            for (ci, chunk) in script.chunks.iter().enumerate() {
                if chunk.ink.intersects(window) {
                    self.bake_chunk(&mut solid, si, ci, &mut scratch, false);
                }
            }
        }
        solid.revision = 0;
        solid.full_revision = 0;
        solid.changes.clear();
        solid
    }

    fn bake_chunk(
        &self,
        solid: &mut SolidBatch,
        script_idx: usize,
        chunk_idx: usize,
        scratch: &mut TriangulateScratch,
        record: bool,
    ) {
        let blocks: Vec<usize> = self.scripts[script_idx].chunks[chunk_idx]
            .blocks
            .clone()
            .collect();
        self.bake_chunk_blocks(solid, script_idx, chunk_idx, &blocks, true, scratch, record);
    }

    fn bake_chunk_blocks(
        &self,
        solid: &mut SolidBatch,
        script_idx: usize,
        chunk_idx: usize,
        blocks: &[usize],
        complete: bool,
        scratch: &mut TriangulateScratch,
        record: bool,
    ) {
        let chunk = &self.scripts[script_idx].chunks[chunk_idx];
        if solid.has_chunk(script_idx, chunk_idx) {
            solid.drop_chunk(script_idx, chunk_idx, chunk.blocks.clone());
        }
        // Bake into a small per-chunk staging buffer first. The exact chunk size is known only
        // after tessellation; copying it into the batch once keeps the batch's own growth
        // controlled instead of letting every `push` inside a block double the large vector.
        let mut vertices: Vec<SolidVertex> = Vec::new();
        let mut indices: Vec<u32> = Vec::new();
        let mut paths: Vec<(usize, Range<usize>)> = Vec::with_capacity(blocks.len());
        for &index in blocks {
            let path = self.bake_block(
                &self.scripts[script_idx].blocks[index],
                &mut vertices,
                &mut indices,
                scratch,
            );
            paths.push((index, path));
        }
        let v_start = solid.alloc_vertices(vertices.len());
        let i_start = solid.alloc_indices(indices.len());
        solid.vertices[v_start..v_start + vertices.len()].copy_from_slice(&vertices);
        for (slot, &index) in solid.indices[i_start..i_start + indices.len()]
            .iter_mut()
            .zip(&indices)
        {
            *slot = index + v_start as u32;
        }
        for (block, path) in paths {
            solid.path_vertices[script_idx][block] = path.start + v_start..path.end + v_start;
            solid.baked_blocks[script_idx][block] = true;
        }
        let geometry = ChunkGeometry {
            vertices: v_start..v_start + vertices.len(),
            indices: i_start as u32..(i_start + indices.len()) as u32,
        };
        solid.live_vertices += geometry.vertices.len();
        solid.live_indices += geometry.indices.len();
        if record {
            solid.revision = solid.revision.wrapping_add(1);
            solid.changes.push(SolidChange::Appended {
                revision: solid.revision,
                vertices: geometry.vertices.clone(),
                indices: geometry.indices.clone(),
            });
            if solid.changes.len() > 256 {
                solid.changes.drain(..128);
            }
        }
        solid.chunk_geometry[script_idx][chunk_idx] = Some(geometry);
        solid.chunk_complete[script_idx][chunk_idx] = complete;
        solid.chunk_revision[script_idx][chunk_idx] = solid.revision;
    }

    fn maybe_compact(&self, solid: &mut SolidBatch) {
        if solid.dead_vertices() > solid.live_vertices.max(1)
            || solid.dead_indices() > solid.live_indices.max(1)
        {
            self.compact(solid);
        }
    }

    /// Move the held chunks to the front of the vertex/index buffers in place, reclaiming the
    /// space of dropped chunks without allocating a second batch.
    fn compact(&self, solid: &mut SolidBatch) {
        if solid.dead_vertices() == 0 && solid.dead_indices() == 0 {
            return;
        }
        // Chunks can sit at any offset order, so move vertices and indices forward in their own
        // old buffer order; that guarantees a destination never overwrites an unprocessed chunk.
        let mut live: Vec<(usize, usize, ChunkGeometry)> = Vec::new();
        for (si, script) in self.scripts.iter().enumerate() {
            for (ci, _) in script.chunks.iter().enumerate() {
                if let Some(geometry) = solid.chunk_geometry[si][ci].clone() {
                    live.push((si, ci, geometry));
                }
            }
        }
        let mut new_vertices: Vec<Vec<Option<Range<usize>>>> = self
            .scripts
            .iter()
            .map(|script| vec![None; script.chunks.len()])
            .collect();
        let mut by_vertices = live.clone();
        by_vertices.sort_by_key(|(_, _, geometry)| geometry.vertices.start);
        let mut write_v = 0usize;
        for (si, ci, geometry) in &by_vertices {
            let geometry = geometry;
            let delta = write_v as isize - geometry.vertices.start as isize;
            if geometry.vertices.start != write_v {
                solid
                    .vertices
                    .copy_within(geometry.vertices.clone(), write_v);
            }
            for block in self.scripts[*si].chunks[*ci].blocks.clone() {
                let path = &mut solid.path_vertices[*si][block];
                if !path.is_empty() {
                    path.start = (path.start as isize + delta) as usize;
                    path.end = (path.end as isize + delta) as usize;
                }
            }
            new_vertices[*si][*ci] =
                Some(write_v..write_v + geometry.vertices.len());
            write_v += geometry.vertices.len();
        }
        let mut by_indices = live;
        by_indices.sort_by_key(|(_, _, geometry)| geometry.indices.start);
        let mut write_i = 0usize;
        for (si, ci, geometry) in by_indices {
            let new_vertices = new_vertices[si][ci]
                .clone()
                .expect("held chunk has a compacted vertex range");
            let delta = new_vertices.start as isize - geometry.vertices.start as isize;
            let i_len = geometry.indices.len();
            if geometry.indices.start as usize != write_i {
                solid.indices.copy_within(
                    geometry.indices.start as usize..geometry.indices.end as usize,
                    write_i,
                );
            }
            for index in &mut solid.indices[write_i..write_i + i_len] {
                *index = (*index as isize + delta) as u32;
            }
            solid.chunk_geometry[si][ci] = Some(ChunkGeometry {
                vertices: new_vertices,
                indices: write_i as u32..(write_i + i_len) as u32,
            });
            write_i += i_len;
        }
        debug_assert_eq!(write_v, solid.live_vertices);
        debug_assert_eq!(write_i, solid.live_indices);
        solid.vertices.truncate(write_v);
        solid.indices.truncate(write_i);
        solid.free_vertices.clear();
        solid.free_indices.clear();
        solid.revision = solid.revision.wrapping_add(1);
        solid.full_revision = solid.revision;
        solid.changes.clear();
        solid.changes.push(SolidChange::Rewritten {
            revision: solid.revision,
        });
    }

    /// Append one block's geometry to `vertices`/`indices` and return the vertex slice of its
    /// outline.
    fn bake_block(
        &self,
        block: &PlacedBlock,
        vertices: &mut Vec<SolidVertex>,
        indices: &mut Vec<u32>,
        scratch: &mut TriangulateScratch,
    ) -> Range<usize> {
        let marker = self
            .marker
            .as_ref()
            .and_then(|(id, color)| (*id == block.id).then_some(*color));
        if marker.is_none() {
            return append_baked_visual(
                &block.measure,
                self.flatten,
                block.at,
                vertices,
                indices,
                scratch,
            );
        }
        bake_visual(&block.measure, block.at, marker, self.flatten, vertices, indices, scratch)
    }

    /// Translate one script's bounds, blocks, solid vertices, text runs, and images by `delta`
    /// (used by `Flyout::build` when positioning stacked toolbox templates).
    pub(crate) fn translate_script(&mut self, script_idx: usize, delta: Vec2) {
        if delta == Vec2::ZERO {
            return;
        }
        *self.visibility.get_mut() = Default::default();
        let script = &mut self.scripts[script_idx];
        script.bounds = script.bounds.translate(delta);
        for block in &mut script.blocks {
            block.at += delta;
            block.bounds = block.bounds.translate(delta);
            block.ink = block.ink.translate(delta);
        }
        for chunk in &mut script.chunks {
            chunk.bounds = chunk.bounds.translate(delta);
            chunk.ink = chunk.ink.translate(delta);
        }
        let img_range = script.image_range.clone();
        for img in &mut self.fallback_images[img_range] {
            img.rect = img.rect.translate(delta);
        }
        let solid = Arc::make_mut(self.solid.get_mut());
        if !solid.vertices.is_empty() {
            for v_range in solid.script_vertex_runs(script_idx) {
                for v in &mut solid.vertices[v_range] {
                    v.pos[0] += delta.x;
                    v.pos[1] += delta.y;
                }
            }
            solid.revision = solid.revision.wrapping_add(1);
            solid.changes.push(SolidChange::Translated {
                revision: solid.revision,
                script: script_idx,
            });
            if solid.changes.len() > 256 {
                solid.changes.drain(..128);
            }
        }
        if self.block_index.len() > WHOLE_GEOMETRY_BLOCKS {
            // The moved script may have entered or left the window: check on the next cover.
            self.cover_dirty.set(true);
            self.cover_pending.set(true);
        }
        let text = Arc::make_mut(&mut self.text);
        let t_range = text.script_run_ranges[script_idx].clone();
        for run in &mut text.runs[t_range] {
            run.world_pos += delta;
        }
        text.revision = text.revision.wrapping_add(1);
        if text.translated_scripts.len() >= 128 {
            text.translated_scripts.drain(..64);
        }
        text.translated_scripts
            .push((text.revision, script_idx, delta));
    }

    /// Recompute global bounds and spatial hash grid after batch script translations.
    pub(crate) fn rebuild_spatial_index(&mut self) {
        self.bounds = self
            .scripts
            .iter()
            .fold(None, |acc, s| Some(acc.map_or(s.bounds, |b| b.union(s.bounds))));
        self.spatial = SpatialGrid::build(&self.scripts, &self.draw_order);
    }

    /// Move a script to the front of the draw order without touching its baked geometry.
    /// Callers rebuild the spatial index once after pairing this with any translations.
    pub(crate) fn bring_script_to_front(&mut self, script_idx: usize) {
        let Some(order_idx) = self.draw_order.iter().position(|&idx| idx == script_idx) else {
            return;
        };
        if order_idx + 1 == self.draw_order.len() {
            return;
        }
        let idx = self.draw_order.remove(order_idx);
        self.draw_order.push(idx);
        *self.visibility.get_mut() = Default::default();
    }

    pub fn block(&self, id: &str) -> Option<&PlacedBlock> {
        let &(script, block) = self.block_index.get(id)?;
        self.scripts.get(script)?.blocks.get(block)
    }

    pub fn script_index_of(&self, id: &str) -> Option<usize> {
        self.block_index.get(id).map(|&(script, _)| script)
    }

    /// Point hit-test restricted to `viewport` in workspace coordinates.
    ///
    /// A pointer can only select what it could have painted, so callers pass the visible viewport
    /// (which they already clip to). Stacks and blocks outside it are skipped without touching
    /// their geometry, keeping hit-testing O(visible).
    pub fn hit_in(&self, at: Pos2, viewport: Rect) -> Option<&PlacedBlock> {
        let candidates = self.spatial.query_point(at)?;
        for &(si, bi) in candidates.iter().rev() {
            let script = &self.scripts[si as usize];
            if !script.bounds.intersects(viewport) {
                continue;
            }
            let block = &script.blocks[bi as usize];
            if block.ink.intersects(viewport)
                && block.bounds.contains(at)
                && block.measure.outline.hit(at - block.at.to_vec2())
            {
                return Some(block);
            }
        }
        None
    }

    /// Visit intersecting blocks in cell traversal order. Each block belongs to the
    /// first cell shared by its bounds and the query, so multi-cell entries need no seen set.
    pub fn query_rect(&self, bounds: Rect) -> impl Iterator<Item = (&Id, &PlacedBlock)> {
        let bounds = bounds.expand(CULL_MARGIN);
        let (x0, x1, y0, y1) = SpatialGrid::cell_range(bounds);
        (y0..=y1).flat_map(move |y| {
            (x0..=x1).flat_map(move |x| {
                self.spatial
                    .cells
                    .get(&(x, y))
                    .into_iter()
                    .flatten()
                    .filter_map(move |&(si, bi)| {
                        let script = &self.scripts[si as usize];
                        let block = &script.blocks[bi as usize];
                        if !block.bounds.intersects(bounds) {
                            return None;
                        }
                        let (bx, _, by, _) = SpatialGrid::cell_range(block.bounds);
                        (x == x0.max(bx) && y == y0.max(by)).then_some((&script.root, block))
                    })
            })
        })
    }

    /// Chunks whose ink intersects `viewport`, in painting order.
    ///
    /// One entry per [`CHUNK_BLOCKS`]-sized run, so a 2,000-block stack that fills the screen yields
    /// a handful of entries per frame instead of 2,000.
    pub fn visible_chunks<'a>(&'a self, viewport: Rect) -> Vec<(&'a Script, &'a Chunk)> {
        let mut out = Vec::new();
        for &script_idx in &self.draw_order {
            let script = &self.scripts[script_idx];
            if !script.bounds.intersects(viewport) {
                continue;
            }
            for chunk in &script.chunks {
                if chunk.ink.intersects(viewport) {
                    out.push((script, chunk));
                }
            }
        }
        out
    }

}

#[derive(Clone)]
enum Token {
    Label(Rc<str>),
    Arg(Rc<Arg>),
}

/// Definition rows interpolated once per layout build and shared by every block that uses the
/// same definition; the workspace repeats a few dozen definitions thousands of times.
#[derive(Default)]
struct RowCache {
    bases: FxHashMap<usize, Rc<Vec<(Token, RowAlign)>>>,
}

impl RowCache {
    fn base(&mut self, def: &Definition) -> Rc<Vec<(Token, RowAlign)>> {
        let key = std::ptr::from_ref(def) as usize;
        if let Some(found) = self.bases.get(&key) {
            return found.clone();
        }
        let mut tokens = Vec::new();
        for (raw_msg, args, align) in &def.rows {
            let resolved = resolved_message(raw_msg);
            for token in interpolate(&resolved, args) {
                tokens.push((token, *align));
            }
        }
        let tokens = Rc::new(tokens);
        self.bases.insert(key, tokens.clone());
        tokens
    }
}

#[derive(Default)]
struct Row {
    inline: Vec<Token>,
    statement: Option<String>,
    align: RowAlign,
}

fn interpolate(message: &str, args: &[Arg]) -> Vec<Token> {
    let mut tokens = Vec::new();
    let mut rest = message;
    let mut label = String::new();
    while let Some((text, tail)) = rest.split_once('%') {
        label.push_str(text);
        let digits = tail.bytes().take_while(u8::is_ascii_digit).count();
        if let Some(arg) = tail[..digits]
            .parse::<usize>()
            .ok()
            .and_then(|n| n.checked_sub(1))
            .and_then(|i| args.get(i))
        {
            if !label.trim().is_empty() {
                tokens.push(Token::Label(Rc::from(label.trim())));
            }
            label.clear();
            tokens.push(Token::Arg(Rc::new(arg.clone())));
            rest = &tail[digits..];
        } else if let Some(tail) = tail.strip_prefix('%') {
            label.push('%');
            rest = tail;
        } else {
            label.push('%');
            rest = tail;
        }
    }
    label.push_str(rest);
    if !label.trim().is_empty() {
        tokens.push(Token::Label(Rc::from(label.trim())));
    }
    tokens
}

thread_local! {
    /// Resolved block label templates for the current locale, shared by every block that uses
    /// the same definition. Large workspaces repeat a handful of labels thousands of times.
    static RESOLVED_MESSAGES: RefCell<(rw_i18n::Locale, usize, FxHashMap<String, Rc<str>>)> =
        RefCell::new((rw_i18n::locale(), rw_i18n::revision(), FxHashMap::default()));
}

fn resolved_message(raw: &str) -> Rc<str> {
    if !raw.contains("%{BKY_") {
        return Rc::from(raw);
    }
    let locale = rw_i18n::locale();
    let revision = rw_i18n::revision();
    RESOLVED_MESSAGES.with(|cell| {
        let mut cache = cell.borrow_mut();
        if cache.0 != locale || cache.1 != revision {
            cache.0 = locale;
            cache.1 = revision;
            cache.2.clear();
        }
        if let Some(found) = cache.2.get(raw) {
            return found.clone();
        }
        let resolved: Rc<str> = Rc::from(message(raw).as_ref());
        cache.2.insert(raw.to_owned(), resolved.clone());
        resolved
    })
}

/// Field kinds whose rendered text comes only from the block itself, never from the project
/// (no variable, costume, sound or target lookups).
fn static_field_kind(kind: &str) -> bool {
    matches!(
        kind,
        "field_input"
            | "field_number"
            | "field_angle"
            | "field_note"
            | "field_colour"
            | "field_matrix"
            | "field_label"
            | "field_image"
            | "field_vertical_separator"
    )
}

/// Key under which an input-less, next-less reporter's [`Measure`] can be shared by every block
/// with the same visible content. Such a block has no ports or children, so nothing in its
/// `Measure` refers to its own id, and its fields are all static kinds.
#[derive(Clone, Copy)]
struct StackMetrics {
    height: f32,
    width: f32,
    tail_has_next: bool,
}

struct RowEntry {
    sig: RowSig,
    template: Arc<Measure>,
    /// Input name for each inline child in `template.children`, so a clone for another block can
    /// point at that block's own input child ids.
    child_names: Vec<Option<String>>,
}

struct RowSig {
    def: usize,
    opcode: String,
    shadow: bool,
    fields: Vec<(String, String, Option<String>, Option<String>)>,
    inputs: Vec<(String, bool, Option<(u8, f32, f32, bool)>)>,
}

fn visible_child_key(
    input: &crate::model::Input,
    measured: &FxHashMap<&str, Arc<Measure>>,
    chain: &FxHashMap<&str, StackMetrics>,
) -> Option<(u8, f32, f32, bool)> {
    let child = input.visible()?;
    let measure = measured.get(child.as_str())?;
    let metrics = chain.get(child.as_str()).copied().unwrap_or(StackMetrics {
        height: measure.stack_height,
        width: measure.stack_width,
        tail_has_next: measure.tail_has_next,
    });
    Some((
        measure.outline.shape as u8,
        metrics.width,
        metrics.height,
        metrics.tail_has_next,
    ))
}

fn row_key_hash(
    block: &Block,
    def_ptr: usize,
    measured: &FxHashMap<&str, Arc<Measure>>,
    chain: &FxHashMap<&str, StackMetrics>,
) -> u64 {
    let mut h = rustc_hash::FxHasher::default();
    block.opcode.hash(&mut h);
    def_ptr.hash(&mut h);
    block.shadow.hash(&mut h);
    block.fields.len().hash(&mut h);
    for (name, field) in &block.fields {
        name.hash(&mut h);
        field.text.hash(&mut h);
        field.id.hash(&mut h);
        field.variable_type.hash(&mut h);
    }
    block.inputs.len().hash(&mut h);
    for (name, input) in &block.inputs {
        name.hash(&mut h);
        input.statement.hash(&mut h);
        match visible_child_key(input, measured, chain) {
            None => 0u8.hash(&mut h),
            Some((shape, width, height, tail)) => {
                1u8.hash(&mut h);
                shape.hash(&mut h);
                hash_f32(&mut h, width);
                hash_f32(&mut h, height);
                tail.hash(&mut h);
            }
        }
    }
    h.finish()
}

fn row_sig(
    block: &Block,
    def_ptr: usize,
    measured: &FxHashMap<&str, Arc<Measure>>,
    chain: &FxHashMap<&str, StackMetrics>,
) -> RowSig {
    RowSig {
        def: def_ptr,
        opcode: block.opcode.clone(),
        shadow: block.shadow,
        fields: block
            .fields
            .iter()
            .map(|(name, field)| {
                (
                    name.clone(),
                    field.text.clone(),
                    field.id.clone(),
                    field.variable_type.clone(),
                )
            })
            .collect(),
        inputs: block
            .inputs
            .iter()
            .map(|(name, input)| {
                (
                    name.clone(),
                    input.statement,
                    visible_child_key(input, measured, chain),
                )
            })
            .collect(),
    }
}

impl RowSig {
    fn matches(
        &self,
        block: &Block,
        def_ptr: usize,
        measured: &FxHashMap<&str, Arc<Measure>>,
        chain: &FxHashMap<&str, StackMetrics>,
    ) -> bool {
        self.def == def_ptr
            && self.opcode == block.opcode
            && self.shadow == block.shadow
            && self.fields.len() == block.fields.len()
            && self.fields.iter().zip(block.fields.iter()).all(
                |((name, text, id, kind), (bname, field))| {
                    name == bname
                        && *text == field.text
                        && *id == field.id
                        && *kind == field.variable_type
                },
            )
            && self.inputs.len() == block.inputs.len()
            && self.inputs.iter().zip(block.inputs.iter()).all(
                |((name, statement, child), (bname, input))| {
                    name == bname
                        && *statement == input.statement
                        && *child == visible_child_key(input, measured, chain)
                },
            )
    }
}

fn static_reporter_key(
    block: &Block,
    def: &Definition,
    definitions: &Definitions,
) -> Option<String> {
    if !block.inputs.is_empty()
        || block.next.is_some()
        || !block.shape(definitions).reporter()
        || !def
            .rows
            .iter()
            .all(|(_, args, _)| args.iter().all(|arg| static_field_kind(&arg.kind)))
    {
        return None;
    }
    fn push_part(key: &mut String, part: &str) {
        key.push_str(&part.len().to_string());
        key.push(':');
        key.push_str(part);
    }
    let mut key = String::with_capacity(32);
    push_part(&mut key, &block.opcode);
    key.push(if block.shadow { '1' } else { '0' });
    for (name, field) in &block.fields {
        push_part(&mut key, name);
        push_part(&mut key, &field.text);
        if let Some(id) = &field.id {
            push_part(&mut key, id);
        }
        if let Some(kind) = &field.variable_type {
            push_part(&mut key, kind);
        }
    }
    Some(key)
}

fn rows(
    block: &Block,
    def: &Definition,
    debugger_blocks: bool,
    cache: &mut RowCache,
) -> Vec<Row> {
    let mut rows = Vec::new();
    let mut inline = Vec::new();
    let mut tokens: Vec<(Token, RowAlign)> = Vec::new();
    if matches!(
        block.opcode.as_str(),
        "procedures_call" | "procedures_prototype" | "procedures_declaration"
    ) {
        let proccode = block
            .mutation
            .as_ref()
            .and_then(|m| m.attr("proccode"))
            .unwrap_or("block");
        // `api.js:527-538`: the call block renders the addon block's localized display name
        // instead of its procedure code.
        let code = if block.opcode == "procedures_call" && debugger_blocks {
            rw_addons::debugger::addon_block_display(proccode).unwrap_or(proccode)
        } else {
            proccode
        };
        let ids = block.argument_ids();
        let mut args = ids.iter();
        for part in parse_proccode(code) {
            match part {
                ProcPart::Label(text) => {
                    tokens.push((Token::Label(Rc::from(text)), RowAlign::Left));
                }
                ProcPart::Arg(kind) => {
                    if let Some(id) = args.next() {
                        tokens.push((
                            Token::Arg(Rc::new(Arg {
                                kind: "input_value".to_owned(),
                                name: id.clone(),
                                check: if kind == 'b' {
                                    Value::from("Boolean")
                                } else {
                                    Value::Null
                                },
                                ..Arg::default()
                            })),
                            RowAlign::Left,
                        ));
                    }
                }
            }
        }
    } else if def.rows.is_empty() {
        tokens.push((Token::Label(Rc::from(block.opcode.replace('_', " "))), RowAlign::Left));
        for name in block.fields.keys() {
            tokens.push((
                Token::Arg(Rc::new(Arg {
                    kind: "field_input".into(),
                    name: name.clone(),
                    ..Arg::default()
                })),
                RowAlign::Left,
            ));
        }
    } else {
        tokens.extend(cache.base(def).iter().cloned());
    }
    for name in block.inputs.keys() {
        if !tokens
            .iter()
            .any(|(token, _)| matches!(token, Token::Arg(arg) if arg.name == *name))
        {
            tokens.push((
                Token::Arg(Rc::new(Arg {
                    name: name.clone(),
                    kind: if block.inputs[name].statement {
                        "input_statement"
                    } else {
                        "input_value"
                    }
                    .into(),
                    ..Arg::default()
                })),
                RowAlign::Left,
            ));
        }
    }
    let mut row_align = RowAlign::Left;
    for (token, align) in tokens {
        match token {
            Token::Arg(arg) if arg.kind == "input_statement" => {
                if !inline.is_empty() {
                    rows.push(Row {
                        inline: std::mem::take(&mut inline),
                        statement: None,
                        align: row_align,
                    });
                    row_align = RowAlign::Left;
                }
                rows.push(Row {
                    inline: Vec::new(),
                    statement: Some(arg.name.clone()),
                    align: RowAlign::Left,
                });
            }
            Token::Arg(ref arg) if arg.kind == "input_dummy" => {}
            other => {
                if align != RowAlign::Left {
                    row_align = align;
                }
                inline.push(other);
            }
        }
    }
    if !inline.is_empty() || rows.is_empty() {
        rows.push(Row {
            inline,
            statement: None,
            align: row_align,
        });
    }
    rows
}

/// Outer-edge padding for reporters based on `SHAPE_IN_SHAPE_PADDING`
/// (`scratch-blocks/core/block_render_svg_vertical.js:448-467`).
fn output_padding(outer: Shape, inner: Option<Shape>, height: f32, m: BlockMetrics) -> f32 {
    let p = m.scale.padding;
    match (outer, inner) {
        (Shape::Boolean, Some(Shape::Boolean)) => 2.0 * GRID_UNIT * p, // 8wu (block_render_svg_vertical.js:452)
        (Shape::Boolean, None) => 5.0 * GRID_UNIT * p, // 20wu (block_render_svg_vertical.js:451)
        (Shape::Boolean, _) => 5.0 * GRID_UNIT * p + (height - m.reporter_height).max(0.0) / 2.0,
        (Shape::Round, Some(Shape::Round)) => 1.0 * GRID_UNIT * p, // 4wu (block_render_svg_vertical.js:459)
        (Shape::Round, Some(Shape::Square)) => 2.0 * GRID_UNIT * p, // 8wu (block_render_svg_vertical.js:460)
        (Shape::Round, _) => 3.0 * GRID_UNIT * p, // 12wu (block_render_svg_vertical.js:457-458)
        (Shape::Square, _) => 2.0 * GRID_UNIT * p, // 8wu (block_render_svg_vertical.js:463-466)
        _ => m.padding,
    }
}

/// High-contrast `quaternary` color table matching
/// `scratch-gui/src/lib/themes/blocks/high-contrast.js:13-82,135-140`.
fn high_contrast_quaternary(category: &str, primary: Color32) -> Color32 {
    match category {
        "motion" => Color32::from_rgb(0xCC, 0xE1, 0xFF),      // high-contrast.js:17
        "looks" => Color32::from_rgb(0xEE, 0xE5, 0xFF),       // high-contrast.js:23
        "sounds" => Color32::from_rgb(0xFF, 0xCC, 0xFF),      // high-contrast.js:29
        "control" => Color32::from_rgb(0xFF, 0xE3, 0xB3),     // high-contrast.js:35
        "event" => Color32::from_rgb(0xFF, 0xF2, 0xCC),       // high-contrast.js:41
        "sensing" => Color32::from_rgb(0xC2, 0xE2, 0xF0),     // high-contrast.js:47
        "pen" => Color32::from_rgb(0xA3, 0xF5, 0xDE),         // high-contrast.js:53
        "operators" => Color32::from_rgb(0xDA, 0xF1, 0xDA),   // high-contrast.js:59
        "data" => Color32::from_rgb(0xFF, 0xE5, 0xCC),        // high-contrast.js:65
        "data_lists" => Color32::from_rgb(0xFF, 0xDD, 0xCC),  // high-contrast.js:71
        "more" => Color32::from_rgb(0xFF, 0xE5, 0xEA),        // high-contrast.js:77
        "addons" => Color32::from_rgb(0x9E, 0xE2, 0xDB),      // high-contrast.js:82
        _ => {
            // Custom extensions lighten primary by blending 60% white (high-contrast.js:135-140).
            let mix = |c: u8| ((c as f32) * 0.4 + 255.0 * 0.6).round() as u8;
            Color32::from_rgb(mix(primary.r()), mix(primary.g()), mix(primary.b()))
        }
    }
}

/// Fast O(1) display label resolution for dropdown/variable fields without allocating and sorting
/// hundreds of costumes/variables per block.
fn resolve_menu_label(
    workspace: &Workspace,
    block: &Block,
    arg: &Arg,
    field: Option<&crate::model::Field>,
    value: &str,
    choices: &impl Fn(&Block, &Arg) -> Vec<(String, String)>,
) -> String {
    if arg.kind == "field_variable" {
        if let Some(var) = workspace.variables.get(value) {
            return var.name.clone();
        }
        if let Some(f) = field {
            return f.text.clone();
        }
    }
    // Check static options directly from arg.options JSON without allocating a Vec.
    if let Some(arr) = arg.options.as_array() {
        let mut first_valid: Option<String> = None;
        for opt in arr {
            if let Some(pair) = opt.as_array()
                && let Some(raw_label) = pair.first().and_then(Value::as_str)
            {
                let is_callback = matches!(pair.get(1), Some(Value::Null));
                if is_callback {
                    continue;
                }
                let label = message(raw_label);
                if first_valid.is_none() {
                    first_valid = Some(label.clone().into_owned());
                }
                match pair.get(1) {
                    Some(Value::String(v)) if v == value => return label.into_owned(),
                    Some(other) if value_text(other) == value => return label.into_owned(),
                    None if value.is_empty() => return label.into_owned(),
                    _ => {}
                }
            }
        }
        if arg.dynamic_menu.is_empty() {
            if let Some(f) = field {
                return f.text.clone();
            }
            if let Some(first) = first_valid {
                return first;
            }
            return value.to_owned();
        }
    }
    // Dynamic menus with localized canonical values (`sensing_of` properties, backdropsMenu):
    if arg.dynamic_menu == "properties" {
        let key = match value {
            "backdrop #" => Some("SENSING_OF_BACKDROPNUMBER"),
            "backdrop name" => Some("SENSING_OF_BACKDROPNAME"),
            "volume" => Some("SENSING_OF_VOLUME"),
            "x position" => Some("SENSING_OF_XPOSITION"),
            "y position" => Some("SENSING_OF_YPOSITION"),
            "direction" => Some("SENSING_OF_DIRECTION"),
            "costume #" => Some("SENSING_OF_COSTUMENUMBER"),
            "costume name" => Some("SENSING_OF_COSTUMENAME"),
            "size" => Some("SENSING_OF_SIZE"),
            _ => None,
        };
        if let Some(msg_key) = key {
            return block_msg_or(msg_key, value).into_owned();
        }
    } else if arg.dynamic_menu == "backdropsMenu" {
        let key = match value {
            "next backdrop" => Some("LOOKS_NEXTBACKDROP"),
            "previous backdrop" => Some("LOOKS_PREVIOUSBACKDROP"),
            "random backdrop" => Some("LOOKS_RANDOMBACKDROP"),
            _ => None,
        };
        if let Some(msg_key) = key {
            return block_msg_or(msg_key, value).into_owned();
        }
    }
    // Dynamic menu: all remaining dynamic entries have label == value, so an explicit field.text is exact.
    if let Some(f) = field {
        return f.text.clone();
    }
    // Fallback (rare: flyout or block missing field)
    let options = choices(block, arg);
    options
        .iter()
        .find(|(_, v)| v != CALLBACK_OPTION_VALUE && v == value)
        .map(|(s, _)| s.to_owned())
        .or_else(|| {
            options
                .iter()
                .find(|(_, v)| v != CALLBACK_OPTION_VALUE)
                .map(|(s, _)| s.to_owned())
        })
        .unwrap_or_else(|| value.to_owned())
}

/// Shaped label widths for one layout build, split by bidi direction.
///
/// The shaped width can differ per direction (a trailing space advances differently inside a
/// bidi embedding, scratch-blocks/core/field.js:641-648), so only runs with the same direction
/// override share a cache entry.
#[derive(Default)]
struct WidthCache {
    plain: FxHashMap<String, f32>,
    ltr: FxHashMap<String, f32>,
    rtl: FxHashMap<String, f32>,
}

fn cached_width(ctx: &Context, text: &str, style: TextStyle, cache: &mut WidthCache) -> f32 {
    if text.is_empty() {
        return 0.0;
    }
    let map = match style.direction {
        None => &mut cache.plain,
        Some(_) if style.resolved_direction().is_rtl() => &mut cache.rtl,
        Some(_) => &mut cache.ltr,
    };
    if let Some(&w) = map.get(text) {
        return w;
    }
    let w = text::measure_width(ctx, text, style);
    if text.len() <= 256 {
        map.insert(text.to_owned(), w);
    }
    w
}

impl Measure {
    #[allow(clippy::too_many_arguments)]
    fn new(
        ctx: &Context,
        id: &str,
        block: &Block,
        def: &Definition,
        workspace: &Workspace,
        definitions: &Definitions,
        palette: Palette,
        settings: Option<&rw_addons::SettingsStore>,
        text_style: TextStyle,
        measured: &FxHashMap<&str, Arc<Measure>>,
        chain: &FxHashMap<&str, StackMetrics>,
        width_cache: &mut WidthCache,
        row_cache: &mut RowCache,
        block_color_cache: &mut FxHashMap<usize, [Color32; 3]>,
        choices: &impl Fn(&Block, &Arg) -> Vec<(String, String)>,
        square_inputs: [bool; 3],
        rtl: bool,
        debugger_blocks: bool,
        flatten: Flatten,
    ) -> Self {
        let metrics = |id: &str| -> StackMetrics {
            chain.get(id).copied().unwrap_or_else(|| {
                measured.get(id).map_or(
                    StackMetrics {
                        height: 0.0,
                        width: 0.0,
                        tail_has_next: false,
                    },
                    |cm| StackMetrics {
                        height: cm.stack_height,
                        width: cm.stack_width,
                        tail_has_next: cm.tail_has_next,
                    },
                )
            })
        };
        let square = match block.opcode.as_str() {
            "text" | "argument_editor_string_number" => square_inputs[0],
            "math_number"
            | "math_integer"
            | "math_whole_number"
            | "math_positive_number"
            | "math_angle"
            | "note" => square_inputs[1],
            "colour_picker" => square_inputs[2],
            _ => false,
        };
        let shape = if square {
            Shape::Square
        } else {
            block.shape(definitions)
        };
        let shadow_field = renders_as_shadow(block);
        let input_text = block.opcode == "text"
            || block.opcode == "note"
            || block.opcode.starts_with("math_")
            || block.opcode.starts_with("argument_editor_")
            || def.category == "textfield";
        let define_hat = block.opcode == "procedures_definition";
        let shape_scale = settings.map_or(
            rw_addons::theme::ShapeScale::DEFAULT,
            rw_addons::SettingsStore::shape_scale,
        );
        let m = BlockMetrics::from(shape_scale);
        let cat_ears = (settings
            .and_then(rw_addons::SettingsStore::cat_blocks)
            .is_some()
            && (define_hat || shape == Shape::Hat))
        .then_some(crate::geometry::CatEars::Up);
        // scratch-gui addons/api.js:503-525 (`BlockSvg.prototype.updateColour`): a
        // `procedures_call` whose procedure code belongs to an addon block takes the addon
        // category's colours (`theme.getBlockColors().addons`) instead of `more`.
        let addon_block = block.opcode == "procedures_call"
            && debugger_blocks
            && block
                .mutation
                .as_ref()
                .and_then(|m| m.attr("proccode"))
                .is_some_and(rw_addons::debugger::is_addon_block);
        let mut colors = if addon_block {
            palette.category("addons")
        } else {
            *block_color_cache
                .entry(std::ptr::from_ref(def) as usize)
                .or_insert_with(|| palette.block(def))
        };
        let block_colors = settings.and_then(|settings| {
            if addon_block {
                return settings.block_colors("addons", None);
            }
            let ext_override = if def.extension
                && def.category != "addons"
                && def.category != "a-b"
                && settings.color_setting("editor-theme3", "Pen-color").is_none()
            {
                Some(colors[0])
            } else {
                None
            };
            settings.block_colors(&def.category, ext_override)
        });
        let field_colors = settings.and_then(rw_addons::SettingsStore::field_colors);
        let theme3_text_mode = settings
            .filter(|s| s.enabled("editor-theme3"))
            .map(|s| s.string_setting("editor-theme3", "text"));
        let colored_text_mode = matches!(theme3_text_mode, Some("colorOnWhite" | "colorOnBlack"));
        let is_high_contrast = palette.get("text") == Color32::BLACK;
        let mut empty_color = colors[2];
        // Three and Dark themes use tertiary (`colors[2]`) as `quaternary` for open dropdown fill
        // (scratch-gui/src/lib/themes/blocks/three.js, dark.js); HighContrast defines explicit light
        // `quaternary` colors (scratch-gui/src/lib/themes/blocks/high-contrast.js:13-82).
        let mut quaternary = if is_high_contrast {
            high_contrast_quaternary(&def.category, colors[0])
        } else {
            colors[2]
        };
        if let Some(custom) = block_colors {
            colors = [custom.primary, custom.secondary, custom.tertiary];
            quaternary = custom.quaternary;
            empty_color = if colored_text_mode {
                custom.quaternary
            } else {
                custom.tertiary
            };
        }
        if input_text {
            colors
                .fill(field_colors.map_or_else(|| palette.get("textField"), |custom| custom.input));
            quaternary = colors[0];
            empty_color = colors[2];
        } else if block.opcode == "colour_picker" {
            colors[0] = block
                .fields
                .get("COLOUR")
                .and_then(|f| parse_color(&f.text))
                .unwrap_or(Color32::RED);
        } else if shadow_field {
            colors[0] = colors[1];
        }
        let text_color = if input_text {
            field_colors.map_or_else(|| palette.get("textFieldText"), |custom| custom.input_text)
        } else {
            block_colors.map_or_else(|| palette.get("text"), |custom| custom.text)
        };
        // Dropdown chevron color:
        // - White (`dropdown-arrow.svg`) by default on colored blocks (`scratch-blocks/media/dropdown-arrow.svg`)
        // - Black (`#000`) under High Contrast (`scratch-gui/src/lib/themes/blocks/high-contrast-media/blocks-media/dropdown-arrow.svg`)
        // - `textFieldText` (`#575E75` light / `#E5E5E5` dark / `#000` HC) on `field_numberdropdown` (`scratch-blocks/core/field_textdropdown.js:99`)
        let arrow_color = if field_colors.is_some_and(|fc| fc.dark_icons)
            || input_text
            || is_high_contrast
            || text_color == Color32::BLACK
        {
            text_color
        } else {
            Color32::WHITE
        };
        let dropdown_fill = if matches!(
            theme3_text_mode,
            Some("black" | "colorOnWhite" | "colorOnBlack")
        ) {
            quaternary
        } else {
            colors[0]
        };
        let rows = rows(block, def, debugger_blocks, row_cache);
        let has_mouth = rows.iter().any(|row| row.statement.is_some());
        // Block labels live in Scratch Blocks' RTL block, so they take the block's own direction
        // (a plain `\u202B` RTL embedding covers them; only editable `math_number` fields get the
        // LTR exception, see [`block_field_direction`]).
        let label_direction = block_field_label_direction(rtl);
        let mut width = if has_mouth {
            m.mouth_width
        } else if shape == Shape::Hat {
            START_HAT_MIN_WIDTH * shape_scale.padding.max(1.0)
        } else if shape.reporter() {
            if shadow_field {
                m.shadow_width
            } else {
                m.reporter_width
            }
        } else {
            m.stack_width
        };
        let mut y = 0.0;
        let mut mouths = Vec::new();
        let mut children = Vec::new();
        let mut empty = Vec::new();
        let mut ports = Vec::new();
        let mut fields = Vec::new();
        let mut decorations = Vec::new();
        struct AlignedRow {
            align: RowAlign,
            row_end: f32,
            decorations: Range<usize>,
            fields: Range<usize>,
            children: Range<usize>,
        }
        let mut inherited_width: f32 = 0.0;
        let mut aligned_rows: Vec<AlignedRow> = Vec::new();
        if define_hat {
            // Scratch Blocks renders `procedures_definition` on a single inline row:
            // `[leading label (e.g. "define")] [custom_block prototype] [trailing label (e.g. "を定義")]`
            let raw_msg = def
                .rows
                .first()
                .map(|(m, _, _)| m.as_str())
                .unwrap_or("%{BKY_PROCEDURES_DEFINITION}");
            let resolved = resolved_message(raw_msg);
            let (leading, trailing) = match resolved.split_once("%1") {
                Some((l, t)) => (l.trim(), t.trim()),
                None => (resolved.trim(), ""),
            };
            let child = block
                .inputs
                .get("custom_block")
                .and_then(|i| i.visible())
                .and_then(|cid| measured.get(cid.as_str()).map(|m| (cid, m)));
            let proto_w = child.map_or(m.stack_width, |(cid, _)| metrics(cid).width);
            let proto_h = child.map_or(m.stack_height, |(_, cm)| cm.outline.size.y);
            let body_h = (proto_h + 16.0 * shape_scale.padding).max(m.stack_height);
            // Match `block_render_svg_vertical.js`: the prototype connects at `cursorY = 0`
            // (directly below the 20px top hat arc, leaving 16px beneath `proto_h` for its
            // 8px bottom notch + 8px padding) and labels sit at `MIN_STATEMENT_INPUT_HEIGHT` (24px).
            let cy = m.mouth_height;
            let mut x = m.padding;
            if !leading.is_empty() {
                decorations.push(Visual::Text {
                    text: leading.to_owned(),
                    // scratch-blocks/core/field_label.js:90, block_render_svg_vertical.js:378
                    at: pos2(x, cy + FIELD_TOP_PADDING),
                    size: text_style.size,
                    color: text_color,
                    direction: label_direction,
                    field_group: false,
                });
                x += cached_width(ctx, leading, text_style.direction(label_direction), width_cache)
                    + m.padding;
            }
            if let Some((child_id, _)) = child {
                children.push((child_id.clone(), vec2(x, 0.0)));
            }
            ports.push(Port {
                socket: Socket::Input(id.to_owned(), "custom_block".into()),
                at: pos2(x, cy),
                statement: true,
                check: Value::Null,
            });
            x += proto_w;
            // `renderDefineBlock_` places a trailing label (locales whose message is `%1 …`) at
            // `rightSide + 3 * SEP_SPACE_X`, where `rightSide` is the prototype's edge plus
            // `DEFINE_BLOCK_PADDING_RIGHT` (8) minus `DEFINE_HAT_CORNER_RADIUS` (20), so 12wu after
            // the prototype. The painted edge ends `fieldWidth + 24wu` after the prototype
            // (core/block_render_svg_vertical.js:1606-1621).
            if !trailing.is_empty() {
                x += 1.5 * m.padding;
                decorations.push(Visual::Text {
                    text: trailing.to_owned(),
                    // scratch-blocks/core/field_label.js:90, block_render_svg_vertical.js:378
                    at: pos2(x, cy + FIELD_TOP_PADDING),
                    size: text_style.size,
                    color: text_color,
                    direction: label_direction,
                    field_group: false,
                });
                x += cached_width(ctx, trailing, text_style.direction(label_direction), width_cache)
                    + 0.5 * m.padding;
            }
            // The **painted** right edge is `statementEdge + protoWidth + DEFINE_BLOCK_PADDING_RIGHT`
            // (core/block_render_svg_vertical.js:1603-1618); `MIN_BLOCK_X_WITH_STATEMENT` only floors
            // the *unconnected* case and the block's bbox (`this.width`, `computeRightEdge_`). Using
            // the 160wu floor as the outline width left a large empty area right of a short
            // prototype, which is bug #1208.
            let define_edge = if child.is_some() {
                x + m.padding
            } else {
                width.max(x + m.padding)
            };
            // `stack_width` still reports `max(MIN_BLOCK_X_WITH_STATEMENT, statementEdge + proto)`
            // so the flyout hit box, insertion markers and cleanup match `getHeightWidth()`.
            inherited_width = inherited_width.max(m.mouth_width);
            width = define_edge;
            y = body_h;
        } else {
        for (index, row) in rows.iter().enumerate() {
            let following = rows.get(index + 1);
            if let Some(name) = &row.statement {
                let child = block
                    .inputs
                    .get(name)
                    .and_then(|i| i.visible())
                    .and_then(|id| measured.get(id.as_str()).map(|cm| (id, cm)));
                let has_bottom_notch = child.is_none_or(|(cid, _)| metrics(cid).tail_has_next);
                let height = child.map_or(m.mouth_height, |(cid, _)| {
                    let cm = metrics(cid);
                    (cm.height - if has_bottom_notch { m.notch_height } else { 0.0 })
                        .max(m.mouth_height)
                });
                if let Some((child_id, _)) = child {
                    children.push((child_id.clone(), vec2(m.mouth_edge, y)));
                    inherited_width =
                        inherited_width.max(m.mouth_edge + metrics(child_id).width);
                }
                ports.push(Port {
                    socket: Socket::Input(id.to_owned(), name.clone()),
                    at: pos2(m.mouth_edge + m.notch, y),
                    statement: true,
                    check: Value::Null,
                });
                if define_hat {
                    width = if let Some((cid, _)) = child {
                        m.mouth_edge + metrics(cid).width + m.padding
                    } else {
                        width + m.padding
                    };
                    y += height + 16.0 * shape_scale.padding;
                } else {
                    mouths.push(Mouth {
                        top: y,
                        height,
                        edge: m.mouth_edge,
                        bottom_notch: has_bottom_notch,
                    });
                    y += height;
                    if following.is_none_or(|row| row.statement.is_some()) {
                        y += m.mouth_foot;
                    }
                }
                continue;
            }
            let after_mouth = index > 0 && rows[index - 1].statement.is_some();
            let mut height = if shape.reporter() {
                if shadow_field {
                    m.shadow_height
                } else if def.extension {
                    m.reporter_height + m.padding
                } else {
                    m.reporter_height
                }
            } else if after_mouth {
                m.mouth_foot
            } else if def.extension && shape.previous() {
                m.stack_height + m.padding
            } else {
                m.stack_height
            };
            if !row.inline.is_empty() {
                height = height.max(text_style.size + m.row_padding);
            }
            let input = |arg: &Arg| {
                let child = block
                    .inputs
                    .get(&arg.name)
                    .and_then(|i| i.visible())
                    .and_then(|child| measured.get(child.as_str()).map(|cm| (child, cm)));
                let shape = child.map_or_else(
                    || {
                        if permits_boolean_only(&arg.check) {
                            Shape::Boolean
                        } else {
                            Shape::Round
                        }
                    },
                    |(_, cm)| cm.outline.shape,
                );
                let empty_width = match shape {
                    Shape::Square => INPUT_SHAPE_SQUARE_WIDTH, // scratch-blocks/core/block_render_svg_vertical.js:297,938
                    Shape::Boolean => INPUT_SHAPE_HEXAGONAL_WIDTH, // scratch-blocks/core/block_render_svg_vertical.js:276,936
                    _ => INPUT_SHAPE_ROUND_WIDTH, // scratch-blocks/core/block_render_svg_vertical.js:318,940
                };
                let size = child.map_or(
                    vec2(empty_width * shape_scale.padding, m.socket_height),
                    |(cid, _)| {
                        let cm = metrics(cid);
                        vec2(cm.width, cm.height)
                    },
                );
                (child, shape, size)
            };
            let is_value_slot = |arg: &Arg| {
                arg.kind == "input_value"
                    || (arg.kind == "field_dropdown"
                        && !block.fields.contains_key(&arg.name)
                        && block
                            .inputs
                            .get(&arg.name)
                            .and_then(|i| i.visible())
                            .is_some())
            };
            for token in &row.inline {
                if let Token::Arg(arg) = token {
                    height = height.max(if is_value_slot(arg) {
                        input(arg).2.y + m.row_padding
                    } else {
                        arg.height
                    });
                }
            }
            let padding = |token: Option<&Token>| {
                if !shape.reporter() || shadow_field {
                    return m.padding;
                }
                if let Some(Token::Arg(arg)) =
                    token.filter(|t| matches!(t, Token::Arg(a) if is_value_slot(a)))
                {
                    let (_, inner, size) = input(arg);
                    output_padding(shape, Some(inner), size.y + m.row_padding, m)
                } else {
                    output_padding(shape, None, height, m)
                }
            };
            let dec_start = decorations.len();
            let field_start = fields.len();
            let child_start = children.len();
            let mut x = padding(row.inline.first());
            // The leading icon occupies one extra grid unit on extension reporters.
            // scratch-blocks/core/block_render_svg_vertical.js:658-665,1281-1285
            if def.extension && shape.reporter() && index == 0 {
                x += GRID_UNIT;
            }
            let cy = y + height / 2.0;
            for (i, token) in row.inline.iter().enumerate() {
                match token {
                    Token::Label(text) => {
                        let text = block_field_display_text(text);
                        decorations.push(Visual::Text {
                            text: text.to_string(),
                            // scratch-blocks/core/field_label.js:90, block_render_svg_vertical.js:378
                            at: pos2(x, cy + FIELD_TOP_PADDING),
                            size: text_style.size,
                            color: text_color,
                            direction: label_direction,
                            field_group: false,
                        });
                        x += cached_width(
                            ctx,
                            &text,
                            text_style.direction(label_direction),
                            width_cache,
                        );
                    }
                    Token::Arg(arg) if is_value_slot(arg) => {
                        if shape.previous() {
                            // scratch-blocks/core/block_render_svg_vertical.js:409,901
                            x = x.max(m.input_and_field_min_x);
                        }
                        let (child, slot_shape, size) = input(arg);
                        ports.push(Port {
                            socket: Socket::Input(id.to_owned(), arg.name.clone()),
                            at: pos2(x, cy),
                            statement: false,
                            check: arg.check.clone(),
                        });
                        let offset = vec2(x, cy - size.y / 2.0);
                        if let Some((child, _)) = child {
                            children.push((child.clone(), offset));
                        } else {
                            empty.push((
                                Outline {
                                    size,
                                    shape: slot_shape,
                                    mouths: Vec::new(),
                                    define_hat: false,
                                    rtl,
                                    scale: shape_scale,
                                    cat_ears: None,
                                    flatten,
                                },
                                offset,
                            ));
                        }
                        x += size.x;
                    }
                    Token::Arg(arg) if arg.kind == "field_image" => {
                        let size = vec2(arg.width, arg.height);
                        // Only offset the leading extension header icon on row 0; footer icons
                        // such as BlockType.LOOP `media://repeat.svg` stay vertically centered in
                        // the C-block footer row (scratch-blocks/core/block_render_svg_vertical.js:718-728).
                        let icon_y_offset = if def.extension && shape.previous() && index == 0 && i == 0
                        {
                            GRID_UNIT
                        } else {
                            0.0
                        };
                        // scratch-blocks/core/field_image.js:73-74 and
                        // core/block_render_svg_vertical.js:758-765 require an explicit opt-in.
                        let flip_x = rtl && arg.flip_rtl;
                        decorations.push(Visual::Image {
                            source: arg.src.clone(),
                            rect: Rect::from_min_size(
                                pos2(x, cy - size.y / 2.0 + icon_y_offset),
                                size,
                            ),
                            flip_x,
                        });
                        x += size.x;
                    }
                    Token::Arg(arg) if arg.kind == "field_vertical_separator" => {
                        let is_hat = !shape.previous() && shape.next();
                        // scratch-blocks/core/block_render_svg_vertical.js:149 (ICON_SEPARATOR_HEIGHT = 40wu)
                        let sep_h = if is_hat {
                            ICON_SEPARATOR_HEIGHT - CORNER
                        } else {
                            ICON_SEPARATOR_HEIGHT
                        };
                        let sep_top = cy - ICON_SEPARATOR_HEIGHT * 0.5;
                        decorations.push(Visual::Separator {
                            rect: Rect::from_min_size(pos2(x - 0.5, sep_top), vec2(1.0, sep_h)),
                            color: colors[1],
                        });
                        x += 1.0;
                    }
                    Token::Arg(arg) => {
                        if shape.previous()
                            && !matches!(
                                arg.kind.as_str(),
                                "field_label" | "field_label_serializable"
                            )
                        {
                            // scratch-blocks/core/block_render_svg_vertical.js:409,901
                            x = x.max(m.input_and_field_min_x);
                        }
                        let start = x;
                        let field = block.fields.get(&arg.name);
                        let value = field
                            .map(|f| f.id.as_ref().unwrap_or(&f.text).clone())
                            .unwrap_or_else(|| arg.default_value());
                        let menu = is_menu(arg);
                        let text = if menu {
                            resolve_menu_label(workspace, block, arg, field, &value, choices)
                        } else {
                            field.map(|f| f.text.clone()).unwrap_or(value)
                        };
                        if arg.kind == "field_matrix" {
                            let width = crate::special_fields::MATRIX_WIDTH;
                            // scratch-blocks/core/field_matrix.js:230-245
                            decorations.push(Visual::Matrix {
                                at: pos2(x + 4.0, cy - 13.0),
                                cells: crate::special_fields::matrix(&text),
                                off: colors[2],
                            });
                            decorations.push(Visual::Image {
                                source: "dropdown-arrow.svg".into(),
                                rect: Rect::from_min_size(
                                    pos2(
                                        x + 38.0,
                                        cy - FIELD_HEIGHT * 0.5
                                            + (FIELD_HEIGHT - FIELD_DROPDOWN_ARROW_SIZE) * 0.5,
                                    ),
                                    Vec2::splat(FIELD_DROPDOWN_ARROW_SIZE),
                                ),
                                flip_x: false,
                            });
                            fields.push(FieldHit {
                                arg: arg.clone(),
                                rect: Rect::from_min_size(
                                    pos2(x, cy - FIELD_HEIGHT * 0.5),
                                    vec2(width, FIELD_HEIGHT),
                                ),
                            });
                            x += width
                                + if i + 1 == row.inline.len() {
                                    0.0
                                } else {
                                    PADDING
                                };
                            continue;
                        }
                        let color = arg.kind == "field_colour_slider";
                        let editable = !matches!(
                            arg.kind.as_str(),
                            "field_label"
                                | "field_label_serializable"
                                | "field_variable_getter"
                                | "field_image"
                                | "field_vertical_separator"
                                | "field_colour_slider"
                        );
                        let display = if color {
                            std::borrow::Cow::Borrowed("")
                        } else {
                            block_field_display_text(&text)
                        };
                        let field_direction = block_field_direction(&block.opcode, rtl);
                        let text_width = cached_width(
                            ctx,
                            &display,
                            text_style.direction(field_direction),
                            width_cache,
                        );
                        // scratch-blocks/core/block_render_svg_vertical.js:336,342,348,354
                        let base = text_width + if editable { m.editable_field_padding } else { 0.0 };
                        // Dropdown arrow span: DROPDOWN_ARROW_PADDING(8) + ARROW_SIZE(12) = 20wu
                        // (scratch-blocks/core/field_dropdown.js:125, block_render_svg_vertical.js:354)
                        let arrow = if menu {
                            m.dropdown_arrow_padding + FIELD_DROPDOWN_ARROW_SIZE
                        } else {
                            0.0
                        };
                        let boxed = menu && !block.shadow;
                        // BOX_FIELD_PADDING (8wu) on both sides (scratch-blocks/core/field.js:494-497)
                        let box_padding = if boxed { 2.0 * m.box_field_padding } else { 0.0 };
                        let field_width = if color {
                            m.field_width
                        } else if menu && input_text {
                            // field_numberdropdown / field_textdropdown: text pill + dropdown arrow
                            // (scratch-blocks/core/field_textdropdown.js:76)
                            (base + arrow).max(m.field_width)
                        } else if input_text {
                            base.max(m.field_width)
                        } else if menu {
                            base + arrow + box_padding
                        } else {
                            base
                        };
                        if input_text && !menu && row.inline.len() == 1 {
                            x = x.max((SHADOW_WIDTH - field_width) / 2.0);
                        }
                        let field_left = x;
                        if boxed {
                            decorations.push(Visual::DropdownBox {
                                rect: Rect::from_min_size(
                                    pos2(field_left, cy - FIELD_HEIGHT * 0.5),
                                    vec2(field_width, FIELD_HEIGHT),
                                ),
                                fill: dropdown_fill,
                                border: colors[2],
                            });
                        }
                        decorations.push(Visual::Text {
                            text: display.into_owned(),
                            // scratch-blocks/core/field.js:251, block_render_svg_vertical.js:378
                            at: pos2(
                                field_left + (field_width - text_width - arrow) / 2.0,
                                cy + FIELD_TOP_PADDING,
                            ),
                            size: text_style.size,
                            color: text_color,
                            direction: field_direction,
                            // `FieldLabel` / `FieldLabelSerializable` create no `fieldGroup_`;
                            // editable fields, dropdowns and variable pills do.
                            field_group: !matches!(
                                arg.kind.as_str(),
                                "field_label" | "field_label_serializable"
                            ),
                        });
                        if menu {
                            // scratch-blocks/core/field_dropdown.js:125,129 (ARROW_SIZE=12, ARROW_Y=11)
                            let arrow_x = if input_text {
                                field_left + field_width
                                    - FIELD_DROPDOWN_ARROW_SIZE
                                    - DROPDOWN_ARROW_PADDING * 0.5
                            } else {
                                field_left + base + DROPDOWN_ARROW_PADDING * 0.5 + box_padding * 0.5
                            };
                            decorations.push(Visual::Image {
                                source: "dropdown-arrow.svg".into(),
                                rect: Rect::from_min_size(
                                    pos2(arrow_x, cy - FIELD_HEIGHT * 0.5 + FIELD_DROPDOWN_ARROW_Y),
                                    Vec2::splat(FIELD_DROPDOWN_ARROW_SIZE),
                                ),
                                flip_x: false,
                            });
                        }
                        x += field_width;
                        if arg.kind != "field_variable_getter"
                            && arg.kind != "field_label_serializable"
                        {
                            // scratch-blocks/core/field.js:689: shadow input click target is the full shadow block.
                            let hit_rect = if shadow_field && row.inline.len() == 1 {
                                Rect::from_min_max(
                                    pos2(0.0, cy - FIELD_HEIGHT * 0.5),
                                    pos2(
                                        (x + m.padding).max(m.shadow_width),
                                        cy + FIELD_HEIGHT * 0.5,
                                    ),
                                )
                            } else if boxed {
                                Rect::from_min_size(
                                    pos2(field_left, cy - FIELD_HEIGHT * 0.5),
                                    vec2(field_width, FIELD_HEIGHT),
                                )
                            } else {
                                Rect::from_min_max(
                                    pos2(start - 2.0, cy - FIELD_HEIGHT * 0.5),
                                    pos2(x + 2.0, cy + FIELD_HEIGHT * 0.5),
                                )
                            };
                            fields.push(FieldHit {
                                arg: arg.clone(),
                                rect: hit_rect,
                            });
                        }
                    }
                }
                if i + 1 != row.inline.len() {
                    x += m.padding;
                }
            }
            let row_end = x + padding(row.inline.last());
            // Single-label procedure reporters use the centered field position within
            // MIN_BLOCK_X_OUTPUT (scratch-blocks core/block_render_svg_vertical.js:1014–1027,1691–1698).
            let align = if matches!(
                block.opcode.as_str(),
                "argument_reporter_string_number" | "argument_reporter_boolean"
            ) {
                RowAlign::Centre
            } else {
                row.align
            };
            if align != RowAlign::Left {
                aligned_rows.push(AlignedRow {
                    align,
                    row_end,
                    decorations: dec_start..decorations.len(),
                    fields: field_start..fields.len(),
                    children: child_start..children.len(),
                });
            }
            width = width.max(row_end);
            y += height;
        }
        }
        if define_hat && y == 0.0 {
            y = m.stack_height;
        }
        if shape.reporter() {
            // computeRightEdge_ floors output blocks at MIN_BLOCK_X_OUTPUT (48) or, for a
            // single-field shadow, MIN_BLOCK_X_SHADOW_OUTPUT (40).
            // scratch-blocks/core/block_render_svg_vertical.js:1014-1027.
            // Round and hex caps are bottomEdge/2 drawn inside that width
            // (block_render_svg_vertical.js:1148-1152), not a floor of the row height.
            let min_output = if shadow_field {
                m.shadow_width
            } else {
                m.reporter_width
            };
            width = width.max(min_output);
        }
        for aligned in aligned_rows {
            let extra = (width - aligned.row_end).max(0.0);
            let dx = match aligned.align {
                RowAlign::Right => extra,
                RowAlign::Centre => extra / 2.0,
                RowAlign::Left => 0.0,
            };
            if dx > 0.0 {
                let shift = vec2(dx, 0.0);
                for visual in &mut decorations[aligned.decorations] {
                    match visual {
                        Visual::Text { at, .. } | Visual::Matrix { at, .. } => *at += shift,
                        Visual::Image { rect, .. }
                        | Visual::Separator { rect, .. }
                        | Visual::DropdownBox { rect, .. } => *rect = rect.translate(shift),
                    }
                }
                for field in &mut fields[aligned.fields] {
                    field.rect = field.rect.translate(shift);
                }
                for (_, offset) in &mut children[aligned.children] {
                    *offset += shift;
                }
            }
        }
        if shape.next() {
            ports.push(Port {
                socket: Socket::Next(id.to_owned()),
                at: pos2(m.notch, y),
                statement: true,
                check: Value::Null,
            });
        }
        // A Measure describes the block's own row (and inline inputs); the `next` chain is
        // placed and sized separately by the layout builder, so identical rows share one Measure.
        let stack_height = y + if shape.next() { m.notch_height } else { 0.0 };
        let stack_width = width.max(inherited_width);
        let tail_has_next = shape.next();
        if rtl {
            let mirror_rect = |r: Rect| {
                Rect::from_min_max(pos2(width - r.max.x, r.min.y), pos2(width - r.min.x, r.max.y))
            };
            for visual in &mut decorations {
                match visual {
                    Visual::Text {
                        text,
                        at,
                        direction,
                        ..
                    } => {
                        let tw = cached_width(
                            ctx,
                            text,
                            text_style.direction(*direction),
                            width_cache,
                        );
                        at.x = width - (at.x + tw);
                    }
                    Visual::Image { rect, .. }
                    | Visual::Separator { rect, .. }
                    | Visual::DropdownBox { rect, .. } => *rect = mirror_rect(*rect),
                    Visual::Matrix { at, .. } => at.x = width - (at.x + 26.0),
                }
            }
            for field in &mut fields {
                field.rect = mirror_rect(field.rect);
            }
            for port in &mut ports {
                port.at.x = width - port.at.x;
            }
            for (empty_outline, offset) in &mut empty {
                offset.x = width - (offset.x + empty_outline.size.x);
                empty_outline.rtl = true;
            }
            for (child_id, offset) in &mut children {
                let child_w = measured
                    .get(child_id.as_str())
                    .map_or(0.0, |cm| cm.outline.size.x);
                if block.next.as_ref() == Some(child_id) {
                    offset.x = width - child_w;
                } else {
                    offset.x = width - (offset.x + child_w);
                }
            }
        }
        let outline = Outline {
            size: vec2(width, y),
            shape,
            mouths,
            define_hat,
            rtl,
            scale: shape_scale,
            cat_ears,
            flatten,
        };
        let cat_flick_outlines = outline.cat_ears.map(|_| {
            let mut left = outline.clone();
            left.cat_ears = Some(crate::geometry::CatEars::LeftDown);
            let mut right = outline.clone();
            right.cat_ears = Some(crate::geometry::CatEars::RightDown);
            [left, right]
        });
        Self {
            outline,
            cat_flick_outlines,
            colors,
            quaternary,
            arrow_color,
            empty_color,
            decorations,
            fields,
            ports,
            children,
            empty,
            stack_height,
            stack_width,
            tail_has_next,
        }
    }
}

pub(crate) fn permits_boolean_only(check: &Value) -> bool {
    check == "Boolean"
        || check
            .as_array()
            .is_some_and(|values| values.as_slice() == [Value::from("Boolean")])
}

pub(crate) fn is_menu(arg: &Arg) -> bool {
    matches!(
        arg.kind.as_str(),
        "field_dropdown" | "field_numberdropdown" | "field_variable"
    )
}

/// The CSS `direction` a block's non-field label text shapes with.
///
/// Scratch Blocks renders its workspace under `<container dir="LTR">`
/// (`scratch-blocks/core/inject.js:88-92`) and re-orders right-to-left text itself: a label's plain
/// `textContent` inherits the block's direction, which is RTL only for right-to-left locales.
/// Labels never carry the numeric exception below.
pub(crate) fn block_field_label_direction(rtl: bool) -> TextDirection {
    if rtl {
        TextDirection::Rtl
    } else {
        TextDirection::Ltr
    }
}

/// The CSS `direction` a block's field text shapes with.
///
/// Scratch Blocks wraps every field in a bidi embedding when its block is RTL
/// (`scratch-blocks/core/field.js:641-648`): `\\u{202A}…\\u{202C}` (LTR) for an editable
/// `math_number` field, `\\u{202B}…\\u{202C}` (RTL) for everything else. Without the `math_number`
/// exception the neutral `-` of a negative coordinate is reordered behind the digits, which is how
/// the palette painted `-23` as `23-` in Arabic/Hebrew locales.
pub(crate) fn block_field_direction(opcode: &str, rtl: bool) -> TextDirection {
    if opcode == "math_number" {
        // `text = '\\u202A' + text + '\\u202C'` (scratch-blocks/core/field.js:643-644).
        TextDirection::Ltr
    } else {
        block_field_label_direction(rtl)
    }
}

/// A block's painted label computed from the workspace model without a placed [`Measure`].
/// Used by the Find Bar for scripts whose layout is still deferred.
pub(crate) fn block_label_without_measure(
    definitions: &Definitions,
    workspace: &Workspace,
    block: &Block,
) -> Option<String> {
    let def = definition(definitions, &block.opcode)?;
    if def.rows.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    for (raw, args, _) in &def.rows {
        let resolved = resolved_message(raw);
        for token in interpolate(&resolved, args) {
            match token {
                Token::Label(text) => parts.push(text.to_string()),
                Token::Arg(arg) => {
                    if let Some(field) = block.fields.get(&arg.name) {
                        parts.push(block_field_display_text(&field.text).into_owned());
                    } else if let Some(input) =
                        block.inputs.get(&arg.name).and_then(|input| input.visible())
                        && let Some(child) = workspace.blocks.get(input)
                        && let Some(field) = child.fields.values().next()
                    {
                        parts.push(field.text.clone());
                    }
                }
            }
        }
    }
    let label = parts
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    (!label.is_empty()).then_some(label)
}

fn block_field_display_text(text: &str) -> std::borrow::Cow<'_, str> {
    // scratch-blocks/core/field.js:715-730 measures and renders the text after replacing
    // ECMAScript whitespace with NBSP, including the placeholder for an empty field.
    const NBSP: char = '\u{00A0}';
    let is_whitespace = |c: char| {
        matches!(
            c,
            '\t'..='\r' | ' ' | '\u{1680}' | '\u{2000}'..='\u{200A}' |
            '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}' | '\u{FEFF}'
        )
    };
    if text.is_empty() {
        "\u{00A0}".into()
    } else if text.contains(is_whitespace) {
        text.chars()
            .map(|c| if is_whitespace(c) { NBSP } else { c })
            .collect::<String>()
            .into()
    } else {
        text.into()
    }
}

pub(crate) fn block_text_style(
    settings: Option<&rw_addons::SettingsStore>,
    size: f32,
) -> TextStyle {
    let Some(settings) = settings.filter(|settings| settings.enabled("custom-block-text")) else {
        // scratch-blocks/core/css.js:468-472 sets the Helvetica stack and weight 500.
        return TextStyle::new(Font::Blocks, size).weight(Weight::Medium);
    };
    let size = size * settings.number_setting("custom-block-text", "size") as f32 / 100.0;
    let weight = if settings.bool_setting("custom-block-text", "bold") {
        Weight::Bold
    } else {
        Weight::Medium
    };
    TextStyle::new(Font::Blocks, size).weight(weight)
}

pub(crate) fn text_width(ctx: &Context, value: &str, size: f32) -> f32 {
    text::measure_width(
        ctx,
        value,
        TextStyle::new(Font::Blocks, size).weight(Weight::Medium),
    )
}

pub(crate) fn tessellate(
    mesh: &mut egui::Mesh,
    path: &[Pos2],
    offset: Vec2,
    fill: Color32,
    stroke: Stroke,
) {
    geometry::triangulate_polygon_to_egui(mesh, path, offset, fill, stroke);
}

#[cfg(test)]
mod tests {
    use rw_theme::{Accent, Mode, Theme, blocks::BlockTheme};

    use super::*;

    struct Counting;
    static LIVE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    static PEAK: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    unsafe impl std::alloc::GlobalAlloc for Counting {
        unsafe fn alloc(&self, l: std::alloc::Layout) -> *mut u8 {
            use std::sync::atomic::Ordering::Relaxed;
            let now = LIVE.fetch_add(l.size(), Relaxed) + l.size();
            PEAK.fetch_max(now, Relaxed);
            unsafe { std::alloc::System.alloc(l) }
        }
        unsafe fn dealloc(&self, p: *mut u8, l: std::alloc::Layout) {
            LIVE.fetch_sub(l.size(), std::sync::atomic::Ordering::Relaxed);
            unsafe { std::alloc::System.dealloc(p, l) }
        }
    }
    #[global_allocator]
    static COUNTING: Counting = Counting;

    /// Scripts shaped like a large 3D engine's: long chains whose inputs nest several reporters deep.
    fn large_workspace_xml(scripts: usize, chain: usize) -> String {
        fn number(id: &mut usize) -> String {
            *id += 1;
            format!(
                r#"<shadow type="math_number" id="n{id}"><field name="NUM">12.5</field></shadow>"#
            )
        }
        fn sum(id: &mut usize, depth: usize) -> String {
            if depth == 0 {
                return number(id);
            }
            *id += 1;
            let own = *id;
            let (a, b) = (sum(id, depth - 1), number(id));
            format!(
                r#"<block type="operator_add" id="o{own}"><value name="NUM1">{a}</value><value name="NUM2">{b}</value></block>"#
            )
        }
        let mut id = 0;
        let mut out = String::from("<xml>");
        for script in 0..scripts {
            for link in 0..chain {
                id += 1;
                let at = if link == 0 {
                    format!(r#" x="{}" y="0""#, script * 900)
                } else {
                    String::new()
                };
                let input = sum(&mut id, 6);
                out += &format!(
                    r#"<block type="motion_movesteps" id="m{id}"{at}><value name="STEPS">{input}</value>"#
                );
                if link + 1 < chain {
                    out += "<next>";
                }
            }
            out += "</block>";
            out += &"</next></block>".repeat(chain - 1);
        }
        out + "</xml>"
    }

    #[test]
    fn a_large_workspace_stays_small_in_memory() {
        use std::sync::atomic::Ordering::Relaxed;
        let _locale = rw_i18n::test_util::locale_guard("en");
        let mark = |what: &str| {
            let live = LIVE.load(Relaxed);
            let peak = PEAK.swap(live, Relaxed);
            eprintln!("{what}: live {live}, peak {peak} bytes");
        };
        let ctx = Context::default();
        let theme = Theme::new(Mode::Light, Accent::Red, BlockTheme::Three);
        theme.install(&ctx);
        let xml = large_workspace_xml(50, 20);
        mark("start");
        let ws = Workspace::parse(&xml).expect("valid workspace");
        mark("parsed");
        let mut out = None;
        ctx.run_ui(egui::RawInput::default(), |ui| {
            mark("fonts");
            let started = std::time::Instant::now();
            out = Some(Layout::build(
                ui.ctx(),
                &ws,
                &Definitions::new(),
                Palette::new(&theme, false, false),
                None,
                |_, _| Vec::new(),
            ));
            eprintln!("built in {:?}", started.elapsed());
            mark("laid out");
        })
        .drop_without_applying_deltas();
        let layout = out.expect("layout built");
        let blocks = layout.block_index.len();
        assert!(blocks > WHOLE_GEOMETRY_BLOCKS);

        let before = LIVE.load(Relaxed);
        let viewport = Rect::from_min_size(pos2(1000.0, 500.0), vec2(800.0, 600.0));
        layout.cover(viewport);
        let near = LIVE.load(Relaxed).saturating_sub(before);
        let window = layout.solid();
        // Geometry vectors must not carry `Vec`'s doubling spare capacity: unlike a native heap,
        // wasm linear memory never returns that temporary high-water mark to the browser.
        assert!(
            window.vertices.capacity() <= window.vertices.len() + window.vertices.len() / 2 + 512,
            "vertex capacity {} vs len {}",
            window.vertices.capacity(),
            window.vertices.len()
        );
        assert!(
            window.indices.capacity() <= window.indices.len() + window.indices.len() / 2 + 512,
            "index capacity {} vs len {}",
            window.indices.capacity(),
            window.indices.len()
        );
        let whole = layout.bake(Rect::EVERYTHING);
        let all = LIVE.load(Relaxed).saturating_sub(before + near);
        eprintln!("{blocks} blocks: near the viewport {near} bytes, all of them {all} bytes");
        assert!(near * 5 < all, "{near} of {all} bytes baked for one viewport");

        // What the viewport shows is the same as if everything had been baked.
        let mut shown = 0;
        for (si, script) in layout.scripts.iter().enumerate() {
            for (ci, chunk) in script.chunks.iter().enumerate() {
                if !chunk.ink.intersects(viewport) {
                    continue;
                }
                shown += 1;
                let corners = |batch: &SolidBatch| -> Vec<([f32; 2], [u8; 4])> {
                    let range = batch.chunk_indices(si, ci);
                    batch.indices[range.start as usize..range.end as usize]
                        .iter()
                        .map(|&index| {
                            let vertex = batch.vertices[index as usize];
                            (vertex.pos, vertex.color)
                        })
                        .collect()
                };
                assert!(!corners(&window).is_empty());
                assert_eq!(corners(&window), corners(&whole));
            }
        }
        assert!(shown > 0);
        drop(window);
        drop(whole);

        // The margin is filled in bounded steps, then a small pan inside it bakes nothing.
        while layout.cover_pending() {
            layout.prefetch(viewport, COVER_PREFETCH_BLOCKS);
        }
        let filled = layout.solid();
        crate::OUTLINE_BUILDS.with(|count| count.set(0));
        layout.cover(viewport.translate(vec2(60.0, 60.0)));
        assert_eq!(
            crate::OUTLINE_BUILDS.with(|count| count.replace(0)),
            0,
            "panning inside the prefetched window must not bake blocks again"
        );
        // Leaving the window drops the chunks behind and bakes the new viewport.
        layout.cover(viewport.translate(vec2(5000.0, 0.0)));
        assert!(!Arc::ptr_eq(&filled, &layout.solid()));
    }

    struct Lcg(u64);
    impl Lcg {
        fn next(&mut self) -> u32 {
            self.0 = self
                .0
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (self.0 >> 33) as u32
        }
        fn unit(&mut self) -> f32 {
            (self.next() % 10_000) as f32 / 10_000.0
        }
        fn range(&mut self, min: f32, max: f32) -> f32 {
            min + (max - min) * self.unit()
        }
    }

    fn vertex_matches(a: &SolidVertex, b: &SolidVertex) -> bool {
        let near = |x: [f32; 2], y: [f32; 2]| {
            (x[0] - y[0]).abs() <= 5e-2 && (x[1] - y[1]).abs() <= 5e-2
        };
        near(a.pos, b.pos) && near(a.normal, b.normal) && near(a.extrude, b.extrude)
            && a.color == b.color
    }

    fn slice_matches(a: &[SolidVertex], b: &[SolidVertex]) -> bool {
        a.len() == b.len() && a.iter().zip(b).all(|(x, y)| vertex_matches(x, y))
    }

    fn resolved_chunk(batch: &SolidBatch, script: usize, chunk: usize) -> Vec<SolidVertex> {
        let range = batch.chunk_indices(script, chunk);
        batch.indices[range.start as usize..range.end as usize]
            .iter()
            .map(|&index| batch.vertices[index as usize])
            .collect()
    }

    fn resolved_path(batch: &SolidBatch, script: usize, block: usize) -> Vec<SolidVertex> {
        batch.vertices[batch.path_vertices((script, block))].to_vec()
    }

    /// Compare everything the partial batch can draw with a batch baked from scratch for the same
    /// target window: which chunks it holds, their triangles in draw order, and each block outline.
    fn assert_matches_fresh(layout: &Layout, world: Rect, require_complete: bool) -> bool {
        let target = crate::render::expand_pack_world(world);
        let fresh = layout.bake(target);
        let solid = layout.solid();
        let mut saw_pending = false;
        for (si, script) in layout.scripts.iter().enumerate() {
            for (ci, chunk) in script.chunks.iter().enumerate() {
                let held = solid.has_chunk(si, ci);
                if require_complete {
                    assert_eq!(
                        held,
                        fresh.has_chunk(si, ci),
                        "chunk ({si},{ci}) should be held exactly when it intersects the window"
                    );
                }
                if !held {
                    if chunk.ink.intersects(world) {
                        panic!("visible chunk ({si},{ci}) is missing from the partial batch");
                    }
                    if fresh.has_chunk(si, ci) {
                        saw_pending = true;
                    }
                    continue;
                }
                assert!(
                    fresh.has_chunk(si, ci),
                    "partial batch holds chunk ({si},{ci}) outside the window"
                );
                if !solid.is_chunk_complete(si, ci) {
                    assert!(
                        !require_complete,
                        "chunk ({si},{ci}) should be complete after prefetch finishes"
                    );
                    saw_pending = true;
                    for block in chunk.blocks.clone() {
                        let visible = script.blocks[block].ink.intersects(world);
                        let baked = solid.is_block_baked(si, block);
                        if visible {
                            assert!(
                                baked,
                                "visible block ({si},{block}) is missing from a partial chunk"
                            );
                        }
                        if baked {
                            assert!(
                                slice_matches(
                                    &resolved_path(&solid, si, block),
                                    &resolved_path(&fresh, si, block)
                                ),
                                "baked block ({si},{block}) outline differs from a fresh bake"
                            );
                        }
                    }
                    continue;
                }
                let partial_chunk = resolved_chunk(&solid, si, ci);
                let fresh_chunk = resolved_chunk(&fresh, si, ci);
                assert!(
                    slice_matches(&partial_chunk, &fresh_chunk),
                    "chunk ({si},{ci}) geometry differs from a fresh bake: {} vs {} vertices, first diff {:?}",
                    partial_chunk.len(),
                    fresh_chunk.len(),
                    partial_chunk
                        .iter()
                        .zip(&fresh_chunk)
                        .position(|(a, b)| !vertex_matches(a, b))
                        .map(|i| (partial_chunk[i], fresh_chunk[i])),
                );
                for block in chunk.blocks.clone() {
                    assert!(
                        solid.is_block_baked(si, block),
                        "complete chunk ({si},{ci}) is missing block {block}"
                    );
                    assert!(
                        slice_matches(
                            &resolved_path(&solid, si, block),
                            &resolved_path(&fresh, si, block)
                        ),
                        "block ({si},{block}) outline differs from a fresh bake"
                    );
                }
            }
        }
        // Glow/flash fills read the outline ranges; they must line up with the fresh batch too.
        let mut running = BTreeSet::new();
        let mut visible_ids: Vec<Id> = Vec::new();
        for (si, script) in layout.scripts.iter().enumerate() {
            for (ci, chunk) in script.chunks.iter().enumerate() {
                if solid.has_chunk(si, ci) && chunk.ink.intersects(world) {
                    for block in chunk.blocks.clone() {
                        if !solid.is_block_baked(si, block) {
                            continue;
                        }
                        let id = script.blocks[block].id.clone();
                        if visible_ids.len() < 4 {
                            visible_ids.push(id.clone());
                        }
                        running.insert(id);
                    }
                }
            }
        }
        let flash = visible_ids.first().cloned();
        if !visible_ids.is_empty() {
            let mut cached = None;
            let fills = TintedSolid::resolve(&mut cached, layout, &running, flash.as_deref())
                .expect("running blocks have outline fills");
            let ids: Vec<&str> = running
                .iter()
                .map(String::as_str)
                .filter(|id| Some(*id) != flash.as_deref())
                .chain(flash.as_deref())
                .collect();
            assert_eq!(fills.len(), ids.len());
            for ((range, color), id) in fills.iter().zip(ids) {
                let (si, bi) = layout.block_index[id];
                assert!(
                    slice_matches(&solid.vertices[range.clone()], &resolved_path(&fresh, si, bi)),
                    "outline fill of {id} differs from a fresh bake"
                );
                let expected = if Some(id) == flash.as_deref() {
                    Color32::from_rgb(0xff, 0xff, 0x80)
                } else {
                    layout.block(id).unwrap().measure.colors[1]
                };
                assert_eq!(*color, expected);
            }
        }
        saw_pending
    }

    #[test]
    fn partial_geometry_matches_a_fresh_bake_through_random_moves() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let xml = large_workspace_xml(8, 12);
        let workspace = Workspace::parse(&xml).expect("valid workspace");
        let ctx = Context::default();
        let theme = Theme::new(Mode::Light, Accent::Red, BlockTheme::Three);
        theme.install(&ctx);
        let mut out = None;
        ctx.run_ui(egui::RawInput::default(), |ui| {
            out = Some(Layout::build(
                ui.ctx(),
                &workspace,
                &Definitions::new(),
                Palette::new(&theme, false, false),
                None,
                |_, _| Vec::new(),
            ));
        })
        .drop_without_applying_deltas();
        let mut layout = out.expect("layout built");
        assert!(layout.block_index.len() > WHOLE_GEOMETRY_BLOCKS);

        let mut rng = Lcg(0x5eed_1234);
        let mut world = Rect::from_min_size(pos2(0.0, 0.0), vec2(800.0, 600.0));
        for step in 0..28 {
            match rng.next() % 6 {
                0 | 1 => {
                    // Small to moderate scroll.
                    world = world.translate(vec2(
                        rng.range(-400.0, 400.0),
                        rng.range(-400.0, 400.0),
                    ));
                }
                2 => {
                    // Big jump: drops everything behind and appends on another script column.
                    world = world.translate(vec2(
                        rng.range(-1800.0, 1800.0),
                        rng.range(-900.0, 900.0),
                    ));
                }
                3 => {
                    // Zoom in or out around the viewport centre.
                    let center = world.center();
                    let factor = rng.range(0.65, 1.45);
                    let half = world.size() * 0.5 * factor;
                    world = Rect::from_center_size(center, half * 2.0);
                }
                4 => {
                    // Move a script (the fast drop path translates baked vertices in place).
                    let script = (rng.next() as usize) % layout.scripts.len();
                    let delta = vec2(rng.range(-350.0, 350.0), rng.range(-350.0, 350.0));
                    layout.translate_script(script, delta);
                    layout.rebuild_spatial_index();
                }
                _ => {
                    // Alternate between partially prefetched and completely filled windows.
                    layout.cover(world);
                    for _ in 0..(rng.next() % 3) {
                        layout.prefetch(world, COVER_PREFETCH_BLOCKS);
                    }
                }
            }
            layout.cover(world);
            assert_matches_fresh(&layout, world, false);
            let steps = if step % 3 == 0 {
                rng.next() as usize % 4
            } else {
                usize::MAX
            };
            for _ in 0..steps {
                if !layout.cover_pending() {
                    break;
                }
                layout.prefetch(world, 16 + (rng.next() as usize % 64));
            }
            if !layout.cover_pending() {
                assert!(!assert_matches_fresh(&layout, world, true));
            }
        }
        // Fill whatever is left and check one more time; the memory stays bounded by compaction.
        while layout.cover_pending() {
            layout.prefetch(world, COVER_PREFETCH_BLOCKS);
        }
        assert!(!assert_matches_fresh(&layout, world, true));
        let solid = layout.solid();
        assert!(
            solid.vertices.len() <= solid.live_vertices * 2,
            "dropped chunks should be compacted: {} held vs {} live vertices",
            solid.vertices.len(),
            solid.live_vertices
        );
    }

    #[test]
    fn a_marked_block_matches_a_fresh_bake_when_covered_incrementally() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let xml = large_workspace_xml(8, 12);
        let workspace = Workspace::parse(&xml).expect("valid workspace");
        let ctx = Context::default();
        let theme = Theme::new(Mode::Light, Accent::Red, BlockTheme::Three);
        theme.install(&ctx);
        let mut out = None;
        ctx.run_ui(egui::RawInput::default(), |ui| {
            out = Some(Layout::build_with_marker(
                ui.ctx(),
                &workspace,
                &Definitions::new(),
                Palette::new(&theme, false, false),
                None,
                |_, _| Vec::new(),
                Some(("m1", 400.0)),
            ));
        })
        .drop_without_applying_deltas();
        let layout = out.expect("layout built");
        assert!(layout.block_index.len() > WHOLE_GEOMETRY_BLOCKS);
        let world = Rect::from_min_size(pos2(0.0, 0.0), vec2(800.0, 600.0));
        layout.cover(world);
        while layout.cover_pending() {
            layout.prefetch(world, 48);
        }
        assert!(!assert_matches_fresh(&layout, world, true));
        let widened = world.translate(vec2(950.0, 0.0));
        layout.cover(widened);
        while layout.cover_pending() {
            layout.prefetch(widened, 48);
        }
        assert!(!assert_matches_fresh(&layout, widened, true));
    }

    /// What the renderer keeps of one lineage, updated by the same rules as `prepare` in render.rs.
    #[derive(Default)]
    struct Uploaded {
        revision: u64,
        vertices: Vec<SolidVertex>,
        indices: Vec<u32>,
    }

    impl Uploaded {
        fn update(&mut self, solid: &SolidBatch) {
            if solid.indices.is_empty() {
                return;
            }
            let grown = self.vertices.len() < solid.vertices.len()
                || self.indices.len() < solid.indices.len();
            if !grown && self.revision == solid.revision {
                return;
            }
            let incremental = !grown
                && solid.full_revision <= self.revision
                && solid
                    .changes
                    .first()
                    .is_some_and(|first| self.revision + 1 >= first.revision());
            if !incremental {
                // Buffers never shrink; what lies past the end of the batch stays stale.
                let blank = SolidVertex::solid([f32::NAN; 2], [0; 4]);
                self.vertices
                    .resize(self.vertices.len().max(solid.vertices.len()), blank);
                self.indices
                    .resize(self.indices.len().max(solid.indices.len()), u32::MAX);
                self.vertices[..solid.vertices.len()].copy_from_slice(&solid.vertices);
                self.indices[..solid.indices.len()].copy_from_slice(&solid.indices);
            } else {
                for change in &solid.changes {
                    if let SolidChange::Appended {
                        revision,
                        vertices,
                        indices,
                    } = change
                        && *revision > self.revision
                    {
                        self.vertices[vertices.clone()]
                            .copy_from_slice(&solid.vertices[vertices.clone()]);
                        let indices = indices.start as usize..indices.end as usize;
                        self.indices[indices.clone()].copy_from_slice(&solid.indices[indices]);
                    }
                }
            }
            self.revision = solid.revision;
        }
    }

    #[test]
    fn the_renderer_draws_the_new_geometry_after_a_zoom() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let world = Rect::from_min_size(pos2(0.0, 0.0), vec2(900.0, 700.0));
        for xml in [linear_chain_xml(80), large_workspace_xml(8, 200)] {
            let mut layout =
                build_layout_in_current_locale(&xml, Mode::Light, BlockTheme::Three);
            let mut uploaded = Uploaded::default();
            for (step, zoom) in [0.675, 2.0, 0.4, 1.0, 4.0, 0.675].into_iter().enumerate() {
                // A paint callback of the last frame may still hold the batch.
                let held = (step % 2 == 0).then(|| layout.solid());
                layout.set_flatten(Flatten::new(zoom, 1.0));
                loop {
                    layout.cover(world);
                    let solid = layout.solid();
                    uploaded.update(&solid);
                    for (si, script) in layout.scripts.iter().enumerate() {
                        for ci in 0..script.chunks.len() {
                            for index in solid.chunk_indices(si, ci) {
                                let index = index as usize;
                                assert_eq!(uploaded.indices[index], solid.indices[index]);
                                let vertex = solid.indices[index] as usize;
                                assert!(
                                    vertex_matches(
                                        &uploaded.vertices[vertex],
                                        &solid.vertices[vertex]
                                    ),
                                    "stale vertex at zoom {zoom}"
                                );
                            }
                        }
                    }
                    drop(solid);
                    if !layout.cover_pending() {
                        break;
                    }
                    layout.prefetch(world, COVER_PREFETCH_BLOCKS);
                }
                drop(held);
            }
        }
    }

    #[test]
    fn a_small_workspace_is_baked_once_even_when_the_viewport_moves() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let layout = build_layout_in_current_locale(&linear_chain_xml(80), Mode::Light, BlockTheme::Three);
        assert!(layout.block_index.len() <= WHOLE_GEOMETRY_BLOCKS);
        let first = Rect::from_min_size(pos2(0.0, 0.0), vec2(400.0, 400.0));
        layout.cover(first);
        let baked = layout.solid();
        let total_blocks: usize = layout.scripts.iter().map(|s| s.blocks.len()).sum();
        assert!(
            layout
                .scripts
                .iter()
                .enumerate()
                .all(|(si, script)| script
                    .chunks
                    .iter()
                    .enumerate()
                    .all(|(ci, _)| !baked.chunk_indices(si, ci).is_empty()))
        );
        assert_eq!(baked.vertices.len(), layout.bake(Rect::EVERYTHING).vertices.len());
        assert!(total_blocks > 0);
        crate::OUTLINE_BUILDS.with(|count| count.set(0));
        layout.cover(first.translate(vec2(5000.0, 3000.0)));
        layout.prefetch(first, 0);
        assert_eq!(
            crate::OUTLINE_BUILDS.with(|count| count.replace(0)),
            0,
            "a small workspace must keep its single baked batch"
        );
        assert!(Arc::ptr_eq(&baked, &layout.solid()));
        assert!(!layout.cover_pending());
    }

    #[test]
    fn a_finished_prefetch_schedules_no_further_work() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let xml = large_workspace_xml(8, 12);
        let workspace = Workspace::parse(&xml).expect("valid workspace");
        let ctx = Context::default();
        let theme = Theme::new(Mode::Light, Accent::Red, BlockTheme::Three);
        theme.install(&ctx);
        let mut out = None;
        ctx.run_ui(egui::RawInput::default(), |ui| {
            out = Some(Layout::build(
                ui.ctx(),
                &workspace,
                &Definitions::new(),
                Palette::new(&theme, false, false),
                None,
                |_, _| Vec::new(),
            ));
        })
        .drop_without_applying_deltas();
        let layout = out.expect("layout built");
        assert!(layout.block_index.len() > WHOLE_GEOMETRY_BLOCKS);
        let world = Rect::from_min_size(pos2(0.0, 0.0), vec2(800.0, 600.0));
        layout.cover(world);
        let mut frames = 0;
        while layout.cover_pending() {
            layout.prefetch(world, COVER_PREFETCH_BLOCKS);
            frames += 1;
            assert!(frames < 200, "prefetch must make progress every frame");
        }
        let done = layout.solid();
        let revision = done.revision;
        for _ in 0..5 {
            layout.cover(world);
            layout.prefetch(world, COVER_PREFETCH_BLOCKS);
        }
        let again = layout.solid();
        assert!(Arc::ptr_eq(&done, &again));
        assert_eq!(again.revision, revision);
        assert!(!layout.cover_pending());
        assert!(!assert_matches_fresh(&layout, world, true));
    }

    fn build_layout(xml: &str, mode: Mode, blocks: BlockTheme) -> Layout {
        let _locale = rw_i18n::test_util::locale_guard("en");
        build_layout_in_current_locale(xml, mode, blocks)
    }

    /// For callers that already hold a locale guard, whose lock is not reentrant.
    fn build_layout_in_current_locale(xml: &str, mode: Mode, blocks: BlockTheme) -> Layout {
        build_layout_with_settings(xml, mode, blocks, None)
    }

    fn build_layout_with_settings(
        xml: &str,
        mode: Mode,
        blocks: BlockTheme,
        settings: Option<&rw_addons::SettingsStore>,
    ) -> Layout {
        let ws = Workspace::parse(xml).expect("valid test workspace XML");
        let theme = Theme::new(mode, Accent::Red, blocks);
        let ctx = Context::default();
        theme.install(&ctx);
        // `Layout::build` reads the active addon settings from the context, like `Editor::show`.
        if let Some(settings) = settings {
            ctx.data_mut(|d| {
                d.insert_temp(egui::Id::unique("rw-active-addons"), Arc::new(settings.clone()))
            });
        }
        let mut out = None;
        ctx.run_ui(egui::RawInput::default(), |ui| {
            let palette = Palette::new(
                &theme,
                blocks == BlockTheme::Dark,
                blocks == BlockTheme::HighContrast,
            );
            out = Some(Layout::build(
                ui.ctx(),
                &ws,
                &Definitions::new(),
                palette,
                Some(StackAppearance::Script),
                |_, _| Vec::new(),
            ));
        })
        .drop_without_applying_deltas();
        out.expect("layout built")
    }

    fn zebra_settings() -> rw_addons::SettingsStore {
        let mut settings = rw_addons::SettingsStore::default();
        settings.set_enabled("zebra-striping", Some(true)).unwrap();
        settings
            .set_setting("zebra-striping", "shade", serde_json::json!("darker"))
            .unwrap();
        settings
            .set_setting("zebra-striping", "intensity", serde_json::json!(60))
            .unwrap();
        settings
    }

    fn text_color(block: &PlacedBlock, text: &str) -> Option<Color32> {
        block.measure.decorations.iter().find_map(|decoration| match decoration {
            Visual::Text { text: label, color, .. } if label == text => Some(*color),
            _ => None,
        })
    }

    #[test]
    fn repeated_blocks_share_resolved_definition_rows() {
        let xml = r#"<xml>
            <variables><variable id="v">Global 0</variable></variables>
            <block id="a" type="data_setvariableto" x="40" y="40">
                <field name="VARIABLE" id="v">Global 0</field>
                <value name="VALUE"><shadow id="s1" type="text"><field name="TEXT">5</field></shadow></value>
            </block>
            <block id="b" type="data_setvariableto" x="40" y="120">
                <field name="VARIABLE" id="v">Global 0</field>
                <value name="VALUE"><shadow id="s2" type="text"><field name="TEXT">5</field></shadow></value>
            </block>
        </xml>"#;
        let layout = build_layout(xml, Mode::Light, BlockTheme::Three);
        let labels = |id: &str| -> Vec<String> {
            layout
                .block(id)
                .expect("block is laid out")
                .measure
                .decorations
                .iter()
                .filter_map(|decoration| match decoration {
                    Visual::Text { text, .. } => Some(text.clone()),
                    _ => None,
                })
                .collect()
        };
        let first = labels("a");
        assert_eq!(first, labels("b"));
        // Field text replaces spaces with NBSP (`block_field_display_text`).
        for expected in ["set", "Global\u{a0}0", "to"] {
            assert!(
                first.iter().any(|label| label == expected),
                "missing label {expected:?} in {first:?}"
            );
        }
        // The shadow reporters are identical too and must keep their own text.
        let shadow = layout.block("s1").expect("shadow laid out");
        assert!(shadow.measure.decorations.iter().any(|decoration| matches!(
            decoration,
            Visual::Text { text, .. } if text == "5"
        )));
    }

    #[test]
    fn identical_reporters_share_measures_and_stroked_shadows() {
        let xml = r#"<xml>
            <variables><variable id="v">Global 0</variable></variables>
            <block id="a" type="data_setvariableto" x="40" y="40">
                <field name="VARIABLE" id="v">Global 0</field>
                <value name="VALUE"><shadow id="s1" type="text"><field name="TEXT">5</field></shadow></value>
            </block>
            <block id="b" type="data_setvariableto" x="40" y="120">
                <field name="VARIABLE" id="v">Global 0</field>
                <value name="VALUE"><shadow id="s2" type="text"><field name="TEXT">5</field></shadow></value>
            </block>
            <block id="c" type="data_setvariableto" x="40" y="200">
                <field name="VARIABLE" id="v">Global 0</field>
                <value name="VALUE"><shadow id="s3" type="text"><field name="TEXT">6</field></shadow></value>
            </block>
        </xml>"#;
        let layout = build_layout(xml, Mode::Light, BlockTheme::Three);
        let placed = |id: &str| layout.block(id).expect("block laid out");
        assert!(
            Arc::ptr_eq(&placed("s1").measure, &placed("s2").measure),
            "identical shadow reporters share their stroked measure"
        );
        assert!(
            !Arc::ptr_eq(&placed("s1").measure, &placed("s3").measure),
            "different text keeps a different measure"
        );
        assert!(
            !Arc::ptr_eq(&placed("a").measure, &placed("b").measure),
            "blocks with ports (their own ids) must not share a measure"
        );
        assert_eq!(
            placed("s1").measure.colors[2],
            placed("a").measure.colors[2],
            "a shadow reporter is stroked with its parent's tertiary colour"
        );
    }

    #[test]
    fn zebra_striping_keeps_block_label_text_unshaded() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let settings = zebra_settings();
        let xml = r#"<xml>
            <block id="outer" type="control_forever" x="40" y="40">
                <statement name="SUBSTACK">
                    <block id="inner" type="control_forever">
                        <statement name="SUBSTACK">
                            <block id="deep" type="control_forever"/>
                        </statement>
                    </block>
                </statement>
            </block>
        </xml>"#;
        let layout = build_layout_with_settings(xml, Mode::Light, BlockTheme::Three, Some(&settings));
        let outer = layout.block("outer").unwrap();
        let inner = layout.block("inner").unwrap();
        assert_ne!(
            inner.measure.colors[0], outer.measure.colors[0],
            "the nested control block must be striped"
        );
        let outer_label = text_color(outer, "forever").expect("outer label");
        let inner_label = text_color(inner, "forever").expect("inner label");
        assert_eq!(
            inner_label, outer_label,
            "block labels are FieldLabels without a fieldGroup_ and must not be shaded"
        );
    }

    #[test]
    fn zebra_striping_shades_field_group_text() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let settings = zebra_settings();
        let xml = r#"<xml>
            <block id="outer" type="control_repeat" x="40" y="40">
                <value name="TIMES">
                    <shadow id="outer_num" type="math_number"><field name="NUM">10</field></shadow>
                </value>
                <statement name="SUBSTACK">
                    <block id="inner" type="control_repeat">
                        <value name="TIMES">
                            <shadow id="inner_num" type="math_number"><field name="NUM">20</field></shadow>
                        </value>
                    </block>
                </statement>
            </block>
        </xml>"#;
        let layout = build_layout_with_settings(xml, Mode::Light, BlockTheme::Three, Some(&settings));
        let outer_num = layout.block("outer_num").unwrap();
        let inner_num = layout.block("inner_num").unwrap();
        let unshaded = text_color(outer_num, "10").expect("outer field text");
        let shaded = text_color(inner_num, "20").expect("inner field text");
        assert_eq!(shaded, settings.zebra_color(unshaded, 1));
        assert_ne!(
            shaded, unshaded,
            "fieldGroup_ text inside a striped block must still take the zebra filter"
        );
        // The label of the striped block itself stays unshaded.
        assert_eq!(
            text_color(layout.block("inner").unwrap(), "repeat"),
            text_color(layout.block("outer").unwrap(), "repeat"),
            "the nested block label must stay unshaded"
        );
    }

    /// Bug #6: `touching [mouse-pointer v]?`, `touching [colour v]?` and `[ ] > [ ]` are all
    /// `OUTPUT_SHAPE_HEXAGONAL` reporters with one inline row, so scratch-blocks gives them the
    /// identical `MIN_BLOCK_Y_REPORTER` body (`core/block_render_svg_vertical.js:962-976`) and the
    /// same `computeRightEdge_` floor (`:1014-1027`). Their measured heights, their `at.y` and the
    /// y of their inline input must therefore be equal — the reported 1-2px lift means one of them
    /// is being measured taller, which moves its top edge up after grid snapping.
    #[test]
    fn boolean_reporters_with_one_inline_row_share_their_vertical_geometry() {
        let layout = build_layout(
            r#"<xml>
                <block id="touch_obj" type="sensing_touchingobject" x="40" y="40">
                    <value name="TOUCHINGOBJECTMENU">
                        <shadow id="obj_menu" type="sensing_touchingobjectmenu">
                            <field name="TOUCHINGOBJECTMENU">_mouse_</field>
                        </shadow>
                    </value>
                </block>
                <block id="touch_col" type="sensing_touchingcolor" x="40" y="160">
                    <value name="COLOR"><shadow id="picker" type="colour_picker"/></value>
                </block>
                <block id="gt" type="operator_gt" x="40" y="280">
                    <value name="OPERAND1"><shadow id="n1" type="math_number"/></value>
                    <value name="OPERAND2"><shadow id="n2" type="math_number"/></value>
                </block>
            </xml>"#,
            Mode::Light,
            BlockTheme::Three,
        );
        let measure = |id: &str| layout.block(id).unwrap_or_else(|| panic!("{id} laid out"));
        let obj = measure("touch_obj");
        let col = measure("touch_col");
        let gt = measure("gt");
        // Same output shape: all three are hexagonal.
        for (name, block) in [
            ("touching mouse-pointer", obj),
            ("touching colour", col),
            ("gt", gt),
        ] {
            assert_eq!(
                block.measure.outline.shape,
                Shape::Boolean,
                "{name} must be a hexagonal boolean reporter"
            );
        }
        // Same row height -> same outline height (notch-less reporters add nothing below).
        assert_eq!(
            obj.measure.outline.size.y, col.measure.outline.size.y,
            "touching mouse-pointer vs touching colour height"
        );
        assert_eq!(
            gt.measure.outline.size.y, col.measure.outline.size.y,
            "gt vs touching colour height"
        );
        // `MIN_BLOCK_Y_REPORTER` is 40wu (`block_render_svg_vertical.js:100`).
        assert_eq!(obj.measure.outline.size.y, REPORTER_HEIGHT);
        // Every boolean reporter's inline value port sits on the block's vertical centre
        // (`renderDrawRight_`'s `connectionY = cursorY + row.height / 2`, with `cursorY = 0` on the
        // single inline row, `block_render_svg_vertical.js:1300-1312`). Because the port Y is
        // `row.height / 2`, it is the row height itself, so a differing value is the measuring bug.
        let value_port_y = |block: &PlacedBlock| {
            block
                .measure
                .ports
                .iter()
                .find(|port| !port.statement)
                .map(|port| port.at.y)
                .expect("an inline value input")
        };
        let obj_port = value_port_y(obj);
        assert_eq!(obj_port * 2.0, obj.measure.outline.size.y);
        for (name, block) in [("touching colour", col), ("gt", gt)] {
            assert_eq!(
                value_port_y(block),
                obj_port,
                "{name} inline input is not on the same row centre as touching mouse-pointer"
            );
        }
    }

    #[test]
    fn block_field_whitespace_is_normalized_before_shaping() {
        assert_eq!(block_field_display_text("ひょうじ"), "ひょうじ");
        assert_eq!(block_field_display_text("ର ପ୍ରଭାବ କୁ"), "ର\u{a0}ପ୍ରଭାବ\u{a0}କୁ");
        assert_eq!(block_field_display_text("a\u{3000}\tb"), "a\u{a0}\u{a0}b");
        assert_eq!(block_field_display_text(""), "\u{a0}");
    }

    #[test]
    fn flashing_a_procedure_definition_preserves_prototype_and_argument_vertices() {
        let xml = r#"<xml>
            <block id="def" type="procedures_definition" x="0" y="0">
                <statement name="custom_block">
                    <shadow id="proto" type="procedures_prototype">
                        <mutation proccode="demo %s" argumentids='["a"]' argumentnames='["t"]'
                                  argumentdefaults='[""]' warp="false"/>
                        <value name="a"><shadow id="arg" type="argument_reporter_string_number">
                            <field name="VALUE">t</field>
                        </shadow></value>
                    </shadow>
                </statement>
            </block>
        </xml>"#;
        let layout = build_layout(xml, Mode::Light, BlockTheme::Three);
        let arg = layout.block("arg").unwrap();
        layout.cover(Rect::EVERYTHING);
        let mut cached = None;
        let tinted =
            TintedSolid::resolve(&mut cached, &layout, &BTreeSet::new(), Some("def")).unwrap();
        let solid = layout.solid();
        let def_vertices = solid.path_vertices(layout.block_index["def"]);
        let mut vertices = solid.vertices.clone();
        for (range, fill) in tinted.iter() {
            tint_vertices(&mut vertices[range.clone()], *fill);
        }
        assert!(
            vertices[def_vertices.clone()]
                .iter()
                .any(|v| { v.color == Color32::from_rgb(0xff, 0xff, 0x80).to_array() })
        );
        for (index, (before, after)) in solid
            .vertices
            .iter()
            .zip(&vertices)
            .enumerate()
        {
            if !def_vertices.contains(&index) || before.extrude[0].abs() == 1.0 {
                assert_eq!(before.color, after.color);
            }
        }
        let label_x = arg
            .measure
            .decorations
            .iter()
            .find_map(|decoration| match decoration {
                Visual::Text { text, at, .. } if text == "t" => Some(at.x),
                _ => None,
            })
            .unwrap();
        assert!(label_x > arg.measure.outline.size.x / 3.0);
    }

    /// Output blocks use `MIN_BLOCK_X_OUTPUT` / `MIN_BLOCK_X_SHADOW_OUTPUT`, not the row height.
    /// scratch-blocks `computeRightEdge_` (block_render_svg_vertical.js:1014-1027). Round and hex
    /// caps are drawn inside that width (block_render_svg_vertical.js:1148-1152).
    #[test]
    fn reporter_width_uses_output_minimum_not_row_height() {
        let mut xml = String::from(
            r#"<xml>
            <block id="arg_s" type="argument_reporter_string_number" x="0" y="0">
                <field name="VALUE">x</field>
            </block>
            <block id="arg_b" type="argument_reporter_boolean" x="0" y="80">
                <field name="VALUE">b</field>
            </block>
            <block id="holder" type="motion_movesteps" x="0" y="160">
                <value name="STEPS"><shadow id="num" type="math_number"><field name="NUM">1</field></shadow></value>
            </block>
            <block id="round" type="operator_round" x="0" y="240">
                <value name="NUM">"#,
        );
        xml.push_str("<block id=\"h0\" type=\"looks_hide\">");
        for index in 1..8 {
            xml.push_str(&format!("<next><block id=\"h{index}\" type=\"looks_hide\">"));
        }
        xml.push_str("</block>");
        for _ in 1..8 {
            xml.push_str("</next></block>");
        }
        xml.push_str("</value></block></xml>");

        let layout = build_layout(&xml, Mode::Light, BlockTheme::Three);

        for id in ["arg_s", "arg_b"] {
            let block = layout.block(id).unwrap();
            let size = block.measure.outline.size;
            assert!(
                size.x + 0.01 >= REPORTER_WIDTH,
                "{id} width {} is below MIN_BLOCK_X_OUTPUT ({REPORTER_WIDTH})",
                size.x
            );
            assert!(
                size.y + 0.01 < REPORTER_WIDTH,
                "{id} height {} should be the 40px reporter row, not the min width",
                size.y
            );
            assert!(
                size.x > size.y,
                "{id} was widened to its row height ({}); MIN_BLOCK_X_OUTPUT is {REPORTER_WIDTH}",
                size.y
            );
        }

        let num = layout.block("num").unwrap();
        assert_eq!(num.measure.outline.size.x, SHADOW_WIDTH);
        assert_eq!(num.measure.outline.size.y, SHADOW_HEIGHT);

        // A round reporter wrapped around a tall narrow stack used to be forced to `width = height`.
        let round = layout.block("round").unwrap();
        let size = round.measure.outline.size;
        assert!(
            size.x + 1.0 < size.y,
            "operator_round width {} must stay under its height {} (caps are drawn inside the width)",
            size.x,
            size.y
        );
        assert!(
            size.x + 0.01 >= REPORTER_WIDTH,
            "operator_round width {} is below MIN_BLOCK_X_OUTPUT",
            size.x
        );
    }

    #[test]
    fn c_block_statements_start_on_the_same_rows_as_their_notches() {
        let layout = build_layout(
            r#"<xml>
                <block id="if" type="control_if_else">
                    <statement name="SUBSTACK"><block id="then" type="motion_movesteps"/></statement>
                    <statement name="SUBSTACK2"><block id="otherwise" type="motion_movesteps"/></statement>
                </block>
            </xml>"#,
            Mode::Dark,
            BlockTheme::Dark,
        );
        let parent = layout.block("if").unwrap();
        let mouths = &parent.measure.outline.mouths;
        // scratch-blocks/core/block_render_svg_vertical.js:75,81,851-857,1338-1359.
        assert_eq!(mouths[0].top, STACK_HEIGHT);
        assert_eq!(mouths[0].height, STACK_HEIGHT);
        assert_eq!(mouths[1].top, STACK_HEIGHT + mouths[0].height + MOUTH_FOOT);
        for (mouth, id) in mouths.iter().zip(["then", "otherwise"]) {
            let child = layout.block(id).unwrap();
            assert_eq!(child.at - parent.at, vec2(MOUTH_EDGE, mouth.top));
            assert!(mouth.bottom_notch);
        }
    }

    #[test]
    fn procedure_blocks_match_turbowarp_colors_across_all_block_themes() {
        // Mirrors real Scratch/TurboWarp custom block structure:
        // - `procedures_definition` wrapping `<shadow type="procedures_prototype">` with
        //   shadow `argument_reporter_boolean` and `argument_reporter_string_number`
        // - `<block type="procedures_prototype">` (non-shadow Spork/malformed variant, which
        //   still must render as shadowed using `more.secondary` per scratch-vm sb3.js)
        // - `procedures_call` with a shadow `text` input and an empty boolean socket
        // - standalone non-shadow `argument_reporter_boolean` and `argument_reporter_string_number`
        let xml = r#"<xml>
            <block id="def" type="procedures_definition" x="40" y="40">
                <statement name="custom_block">
                    <shadow id="proto" type="procedures_prototype">
                        <mutation proccode="!!! Shutter %b %s" argumentids='["b1","s1"]' argumentnames='["a","x"]' argumentdefaults='["false",""]' warp="false"/>
                        <value name="b1">
                            <shadow id="arg_b_shadow" type="argument_reporter_boolean">
                                <field name="VALUE">a</field>
                            </shadow>
                        </value>
                        <value name="s1">
                            <shadow id="arg_s_shadow" type="argument_reporter_string_number">
                                <field name="VALUE">x</field>
                            </shadow>
                        </value>
                    </shadow>
                </statement>
                <next>
                    <block id="call" type="procedures_call">
                        <mutation proccode="!!! Shutter %b %s" argumentids='["b1","s1"]' warp="false"/>
                        <value name="s1">
                            <shadow id="call_text" type="text">
                                <field name="TEXT">hi</field>
                            </shadow>
                        </value>
                    </block>
                </next>
            </block>
            <block id="def_nonshadow_proto" type="procedures_definition" x="40" y="240">
                <statement name="custom_block">
                    <block id="proto_nonshadow" type="procedures_prototype">
                        <mutation proccode="spork" argumentids='[]' argumentnames='[]' argumentdefaults='[]' warp="false"/>
                    </block>
                </statement>
            </block>
            <block id="arg_b_free" type="argument_reporter_boolean" x="40" y="400">
                <field name="VALUE">a</field>
            </block>
            <block id="arg_s_free" type="argument_reporter_string_number" x="40" y="480">
                <field name="VALUE">x</field>
            </block>
            <block id="arg_ed_b" type="argument_editor_boolean" x="40" y="560">
                <field name="TEXT">flag</field>
            </block>
            <block id="arg_ed_s" type="argument_editor_string_number" x="40" y="640">
                <field name="TEXT">label</field>
            </block>
        </xml>"#;

        struct Expected {
            theme: BlockTheme,
            mode: Mode,
            primary: Color32,
            secondary: Color32,
            tertiary: Color32,
            text: Color32,
            text_field: Color32,
            text_field_text: Color32,
        }

        let cases = [
            Expected {
                theme: BlockTheme::Three,
                mode: Mode::Light,
                primary: Color32::from_rgb(0xFF, 0x66, 0x80),
                secondary: Color32::from_rgb(0xFF, 0x4D, 0x6A),
                tertiary: Color32::from_rgb(0xFF, 0x33, 0x55),
                text: Color32::from_rgb(0xFF, 0xFF, 0xFF),
                text_field: Color32::from_rgb(0xFF, 0xFF, 0xFF),
                text_field_text: Color32::from_rgb(0x57, 0x5E, 0x75),
            },
            Expected {
                theme: BlockTheme::Three,
                mode: Mode::Dark,
                primary: Color32::from_rgb(0xFF, 0x66, 0x80),
                secondary: Color32::from_rgb(0xFF, 0x4D, 0x6A),
                tertiary: Color32::from_rgb(0xFF, 0x33, 0x55),
                text: Color32::from_rgb(0xFF, 0xFF, 0xFF),
                text_field: Color32::from_rgb(0xFF, 0xFF, 0xFF),
                text_field_text: Color32::from_rgb(0x57, 0x5E, 0x75),
            },
            Expected {
                theme: BlockTheme::Dark,
                mode: Mode::Dark,
                primary: Color32::from_rgb(0x33, 0x14, 0x19),
                secondary: Color32::from_rgb(0x4C, 0x4C, 0x4C),
                tertiary: Color32::from_rgb(0xFF, 0x66, 0x80),
                text: Color32::from_rgba_unmultiplied(0xFF, 0xFF, 0xFF, 0xB3),
                text_field: Color32::from_rgb(0x4C, 0x4C, 0x4C),
                text_field_text: Color32::from_rgb(0xE5, 0xE5, 0xE5),
            },
            Expected {
                theme: BlockTheme::HighContrast,
                mode: Mode::Light,
                primary: Color32::from_rgb(0xFF, 0x99, 0xAA),
                secondary: Color32::from_rgb(0xFF, 0xCC, 0xD5),
                tertiary: Color32::from_rgb(0xFF, 0x33, 0x55),
                text: Color32::from_rgb(0x00, 0x00, 0x00),
                text_field: Color32::from_rgb(0xFF, 0xFF, 0xFF),
                text_field_text: Color32::from_rgb(0x00, 0x00, 0x00),
            },
        ];

        for c in cases {
            let layout = build_layout(xml, c.mode, c.theme);

            // `procedures_definition`: fill = more.primary, border = more.tertiary
            let def = layout.block("def").unwrap();
            assert_eq!(def.measure.colors[0], c.primary, "{:?} def fill", c.theme);
            assert_eq!(def.measure.colors[2], c.tertiary, "{:?} def border", c.theme);

            // `procedures_prototype` (shadow): fill = more.secondary, border = more.tertiary
            let proto = layout.block("proto").unwrap();
            assert_eq!(proto.measure.colors[0], c.secondary, "{:?} proto fill", c.theme);
            assert_eq!(proto.measure.colors[2], c.tertiary, "{:?} proto border", c.theme);

            // `procedures_prototype` (even if non-shadow): fill = more.secondary, border = more.tertiary
            let proto_ns = layout.block("proto_nonshadow").unwrap();
            assert_eq!(
                proto_ns.measure.colors[0], c.secondary,
                "{:?} non-shadow proto fill",
                c.theme
            );
            assert_eq!(
                proto_ns.measure.colors[2], c.tertiary,
                "{:?} non-shadow proto border",
                c.theme
            );

            // `procedures_call`: fill = more.primary, border = more.tertiary
            let call = layout.block("call").unwrap();
            assert_eq!(call.measure.colors[0], c.primary, "{:?} call fill", c.theme);
            assert_eq!(call.measure.colors[2], c.tertiary, "{:?} call border", c.theme);
            assert_eq!(
                call.measure.empty_color, c.tertiary,
                "{:?} call empty boolean socket",
                c.theme
            );

            // Shadow text input inside `procedures_call` inherits parent's tertiary border
            let call_text = layout.block("call_text").unwrap();
            assert_eq!(
                call_text.measure.colors[0], c.text_field,
                "{:?} call_text fill",
                c.theme
            );
            assert_eq!(
                call_text.measure.colors[2], c.tertiary,
                "{:?} call_text border",
                c.theme
            );

            // `argument_reporter_boolean` (shadow in prototype AND free): primary fill, tertiary border
            for id in ["arg_b_shadow", "arg_b_free"] {
                let b = layout.block(id).unwrap();
                assert_eq!(b.measure.colors[0], c.primary, "{:?} {id} fill", c.theme);
                assert_eq!(b.measure.colors[2], c.tertiary, "{:?} {id} border", c.theme);
            }

            // `argument_reporter_string_number` (shadow in prototype AND free): primary fill, tertiary border
            for id in ["arg_s_shadow", "arg_s_free"] {
                let s = layout.block(id).unwrap();
                assert_eq!(s.measure.colors[0], c.primary, "{:?} {id} fill", c.theme);
                assert_eq!(s.measure.colors[2], c.tertiary, "{:?} {id} border", c.theme);
            }

            // `argument_editor_*`: textField fill + textFieldText text color
            for id in ["arg_ed_b", "arg_ed_s"] {
                let ed = layout.block(id).unwrap();
                assert_eq!(ed.measure.colors[0], c.text_field, "{:?} {id} fill", c.theme);
                let text_dec = ed.measure.decorations.iter().find_map(|d| match d {
                    Visual::Text { color, .. } => Some(*color),
                    _ => None,
                });
                assert_eq!(
                    text_dec,
                    Some(c.text_field_text),
                    "{:?} {id} text color",
                    c.theme
                );
            }

            // Verify GPU SolidBatch actually emitted primary, secondary, and tertiary vertices
            layout.cover(Rect::EVERYTHING);
            let solid = layout.solid();
            let v_range = solid
                .script_vertex_runs(0)
                .into_iter()
                .next()
                .expect("procedure definition script has baked vertices");
            let script_verts = &solid.vertices[v_range];
            assert!(
                script_verts.iter().any(|v| v.color == c.primary.to_array()),
                "{:?} GPU batch missing primary fill vertices",
                c.theme
            );
            assert!(
                script_verts.iter().any(|v| v.color == c.secondary.to_array()),
                "{:?} GPU batch missing secondary (prototype) fill vertices",
                c.theme
            );
            assert!(
                script_verts.iter().any(|v| v.color == c.tertiary.to_array()),
                "{:?} GPU batch missing tertiary border vertices",
                c.theme
            );

            // Verify procedure label text color in TextScene
            let define_run = layout
                .text
                .runs
                .iter()
                .find(|r| layout.text.unique_strings[r.string_id as usize] == "define")
                .expect("define text run");
            assert_eq!(define_run.color, c.text, "{:?} define text color", c.theme);

            // Verify prototype vertical alignment inside procedures_definition:
            // prototype top aligns with `def.at.y`, leaving 8px clearance below its bottom notch.
            assert_eq!(proto.at.y, def.at.y);
            assert!(
                proto.bounds.max.y + 8.0 <= def.at.y + def.measure.outline.size.y + 0.01,
                "prototype bottom notch ({}) must not collide with definition bottom ({})",
                proto.bounds.max.y,
                def.at.y + def.measure.outline.size.y
            );
        }
    }

    /// A `procedures_definition` hat must hug its prototype: the painted right edge is
    /// `statementEdge + protoWidth + DEFINE_BLOCK_PADDING_RIGHT` (minus the corner radius that the
    /// arc adds back), never the `MIN_BLOCK_X_WITH_STATEMENT` (160wu) statement floor.
    ///
    /// Bug #1208 (`定義 Render`) left a large empty area right of a short prototype because the
    /// 160wu floor was used as the outline width.
    #[test]
    fn define_hat_hugs_its_prototype_for_short_and_long_names() {
        struct Hat {
            width: f32,
            stack_width: f32,
            proto_width: f32,
            /// Prototype's painted right edge relative to the definition's own left edge.
            proto_right: f32,
        }
        let build = |name: &str| {
            let xml = format!(
                r#"<xml>
                    <block id="def" type="procedures_definition" x="40" y="40">
                        <statement name="custom_block">
                            <shadow id="proto" type="procedures_prototype">
                                <mutation proccode="{name}" argumentids='[]' argumentnames='[]' argumentdefaults='[]' warp="false"/>
                            </shadow>
                        </statement>
                    </block>
                </xml>"#
            );
            let layout = build_layout_in_current_locale(&xml, Mode::Light, BlockTheme::Three);
            let def = layout.block("def").unwrap();
            let proto = layout.block("proto").unwrap();
            Hat {
                width: def.measure.outline.size.x,
                stack_width: def.measure.stack_width,
                proto_width: proto.measure.outline.size.x,
                proto_right: (proto.at.x - def.at.x) + proto.measure.outline.size.x,
            }
        };
        for locale in ["en", "ja"] {
            let _locale = rw_i18n::test_util::locale_guard(locale);
            let sep = 2.0 * GRID_UNIT; // SEP_SPACE_X = DEFINE_BLOCK_PADDING_RIGHT (block_render_svg_vertical.js:45,499)
            let short = build("Render");
            let long = build("A much longer procedure name here");
            for (label, hat) in [("short", &short), ("long", &long)] {
                // The right padding from the prototype's painted right edge to the hat's right
                // edge is exactly `DEFINE_BLOCK_PADDING_RIGHT` (2 grid units = 8wu).
                let padding = hat.width - hat.proto_right;
                assert!(
                    (padding - sep).abs() < 0.51,
                    "{locale}/{label}: define hat right padding must be {sep}wu, got {padding} \
                     (hat {} / proto right {})",
                    hat.width,
                    hat.proto_right
                );
                // The hat is wider than its prototype, and the bbox keeps the statement floor for
                // hit-testing and cleanup.
                assert!(hat.width > hat.proto_width);
                assert!(hat.stack_width >= hat.width - 0.01);
            }
            // A longer name paints a wider hat (monotone in the prototype width).
            assert!(
                long.width > short.width + 40.0,
                "{locale}: longer name must widen the hat, got {} -> {}",
                short.width,
                long.width
            );
            // A short prototype must not keep the 160wu statement floor's empty area.
            assert!(
                short.width < 160.0,
                "{locale}: short define hat kept the 160wu floor, got {}",
                short.width
            );
        }
    }

    /// An attached comment is stroked with its block's `getColourTertiary()`
    /// (scratch-blocks core/scratch_block_comment.js:286-294, core/scratch_bubble.js:641-649), so the
    /// layout has to expose that per block.
    #[test]
    fn placed_blocks_report_the_tertiary_colour_attached_comments_stroke_with() {
        let xml = r#"<xml>
            <block id="motion" type="motion_movesteps" x="0" y="0">
                <value name="STEPS"><shadow id="shadow_num" type="math_number"><field name="NUM">10</field></shadow></value>
            </block>
            <block id="looks" type="looks_nextcostume" x="0" y="120"/>
            <block id="events" type="event_whenflagclicked" x="0" y="240">
                <next><block id="control" type="control_wait">
                    <value name="DURATION"><shadow id="control_num" type="math_number"><field name="NUM">1</field></shadow></value>
                </block></next>
            </block>
        </xml>"#;
        let layout = build_layout(xml, Mode::Light, BlockTheme::Three);

        // scratch-blocks/core/colours.js:26-30,36-40,66-70 (motion / looks / events tertiary).
        for (id, tertiary) in [
            ("motion", Color32::from_rgb(0x33, 0x73, 0xCC)),
            ("looks", Color32::from_rgb(0x77, 0x4D, 0xCB)),
            ("events", Color32::from_rgb(0xCC, 0x99, 0x00)),
            ("control", Color32::from_rgb(0xCF, 0x8B, 0x17)),
        ] {
            let block = layout.block(id).unwrap();
            assert_eq!(block.tertiary, tertiary, "{id} tertiary");
            assert_eq!(
                block.measure.colors[2], tertiary,
                "{id} paints that same tertiary as its outline stroke"
            );
        }

        // A shadow inherits its *parent's* tertiary when it connects
        // (scratch-blocks core/block_svg.js:338-346), which is what an attached comment on it uses.
        assert_eq!(
            layout.block("shadow_num").unwrap().tertiary,
            Color32::from_rgb(0x33, 0x73, 0xCC),
            "shadow in a motion block takes the motion tertiary"
        );
        assert_eq!(
            layout.block("control_num").unwrap().tertiary,
            Color32::from_rgb(0xCF, 0x8B, 0x17),
            "shadow in a control block takes the control tertiary"
        );
    }

    /// A linear `next` chain is the shape of the `#700594743` payload: many statements stacked in
    /// one script. The length stays modest so these layout/culling assertions remain fast; the
    /// point of the case is that layout, chunking and culling stay linear in the chain length
    /// rather than collapsing to the whole stack.
    fn linear_chain_xml(blocks: usize) -> String {
        let mut xml =
            String::from("<xml><block id=\"b0\" type=\"event_whenflagclicked\" x=\"0\" y=\"0\">");
        xml.push_str("<next>");
        for index in 1..blocks {
            xml.push_str(&format!("<block id=\"b{index}\" type=\"motion_movesteps\"><next>"));
        }
        // Every `<block>` carries its own `<next>` (empty on the tail), so closing has to unwind
        // the innermost `next` before the block that owns it.
        for _ in 1..=blocks {
            xml.push_str("</next></block>");
        }
        xml.push_str("</xml>");
        xml
    }

    /// Longest chain these tests build.
    const CHAIN: usize = 120;

    #[test]
    fn a_linear_chain_lays_out_as_one_chunked_script() {
        let xml = linear_chain_xml(CHAIN);
        let workspace = Workspace::parse(&xml).expect("linear chain parses");
        assert_eq!(workspace.blocks.len(), CHAIN);
        assert_eq!(workspace.roots.len(), 1);

        let layout = build_layout(&xml, Mode::Light, BlockTheme::Three);
        let script = &layout.scripts[0];
        assert_eq!(script.blocks.len(), CHAIN);
        assert_eq!(script.chunks.len(), CHAIN.div_ceil(CHUNK_BLOCKS));
        let last = &script.blocks[script.blocks.len() - 1];
        assert!(script.bounds.contains_rect(last.bounds));
        // The stack really is much taller than the blocks in it.
        assert!(script.bounds.height() > (CHAIN as f32) * 10.0);
        // A block's ink must stay local to the block: a whole-subtree ink would make the height
        // assertion below meaningless and would defeat chunk culling in `render`.
        for block in &script.blocks {
            assert!(
                block.ink.height() < script.bounds.height() / 4.0,
                "block {} ink spans {} of a {} stack",
                block.id,
                block.ink.height(),
                script.bounds.height()
            );
        }
    }

    #[test]
    fn viewport_culling_skips_off_screen_chunks_but_never_visible_ones() {
        let layout = build_layout(&linear_chain_xml(CHAIN), Mode::Light, BlockTheme::Three);
        let script = &layout.scripts[0];
        let head = script.blocks.first().expect("head block").bounds;
        let tail = script.blocks.last().expect("tail block").bounds;
        assert!(!head.intersects(tail), "the chain must span many viewports");

        let at_top = layout.visible_chunks(head.expand(8.0));
        assert!(!at_top.is_empty());
        assert!(at_top.len() < script.chunks.len());
        assert!(at_top.iter().all(|(_, chunk)| chunk.bounds.min.y <= head.max.y + 16.0));

        let at_bottom = layout.visible_chunks(tail.expand(8.0));
        assert!(!at_bottom.is_empty());
        assert!(at_bottom.len() < script.chunks.len());
        assert!(at_bottom.iter().all(|(_, chunk)| chunk.bounds.max.y >= tail.min.y - 16.0));

        // Neither end touches more than half the stack's chunks.
        assert!(at_top.len() + at_bottom.len() < script.chunks.len());
        // The visible text runs of one end are a fraction of the script's runs.
        let run_count = |range: &std::ops::Range<usize>| range.end - range.start;
        let visible_runs: usize = at_top
            .iter()
            .map(|(_, chunk)| run_count(&chunk.runs))
            .sum();
        let total_runs: usize = layout.text.script_run_ranges[0].len();
        assert!(visible_runs * 2 < total_runs);
    }

    #[test]
    fn spatial_drag_query_yields_each_nearby_block_once() {
        let mut xml = linear_chain_xml(CHAIN);
        let tail = xml.len() - "</xml>".len();
        let second = linear_chain_xml(CHAIN)
            .replace("id=\"b", "id=\"other")
            .replace("x=\"0\"", "x=\"1000\"");
        xml.insert_str(
            tail,
            second
                .trim_start_matches("<xml>")
                .trim_end_matches("</xml>"),
        );
        let layout = build_layout(&xml, Mode::Light, BlockTheme::Three);
        assert_eq!(
            layout
                .scripts
                .iter()
                .map(|script| script.blocks.len())
                .sum::<usize>(),
            240
        );
        let viewport = Rect::from_min_max(pos2(-100.0, 250.0), pos2(600.0, 550.0));
        let results: Vec<_> = layout
            .query_rect(viewport)
            .map(|(_, block)| &block.id)
            .collect();
        let expected: FxHashSet<_> = layout
            .scripts
            .iter()
            .flat_map(|script| &script.blocks)
            .filter(|block| block.bounds.intersects(viewport.expand(CULL_MARGIN)))
            .map(|block| &block.id)
            .collect();
        assert_eq!(results.len(), expected.len());
        assert!(results.into_iter().all(|id| expected.contains(id)));
        assert!(!expected.is_empty() && expected.len() < 24);
    }

    #[test]
    fn chunk_ranges_match_the_blocks_they_cover() {
        let layout = build_layout(&linear_chain_xml(CHAIN), Mode::Light, BlockTheme::Three);
        let script = &layout.scripts[0];
        let text = &layout.text;
        for chunk in &script.chunks {
            let blocks = &script.blocks[chunk.blocks.clone()];
            let expected_runs: usize = blocks
                .iter()
                .map(|block| block.run_range.end - block.run_range.start)
                .sum();
            assert_eq!(chunk.runs.end - chunk.runs.start, expected_runs);
            // Every run in the chunk lies inside the chunk ink, so culling can never drop a glyph.
            for run in &text.runs[chunk.runs.clone()] {
                assert!(
                    chunk.ink.expand(1.0).contains(run.world_pos),
                    "run at {:?} escapes chunk ink {:?}",
                    run.world_pos,
                    chunk.ink
                );
            }
        }
    }

    #[test]
    fn hit_testing_respects_the_viewport() {
        let layout = build_layout(&linear_chain_xml(CHAIN), Mode::Light, BlockTheme::Three);
        let script = &layout.scripts[0];
        let tail = script.blocks.last().expect("tail block");
        let inside = tail.bounds.center();
        assert_eq!(
            layout
                .hit_in(inside, tail.bounds.expand(32.0))
                .map(|b| b.id.as_str()),
            Some(tail.id.as_str())
        );
        // A viewport that excludes the tail block (scrolled away) must not hit it.
        assert!(
            layout
                .hit_in(inside, script.blocks[0].bounds.expand(32.0))
                .is_none()
        );
    }

    /// A block's number field must shape left-to-right in right-to-left locales.
    ///
    /// Scratch Blocks wraps an editable `math_number` field in an LTR embedding
    /// (`scratch-blocks/core/field.js:641-648`) precisely so negative values keep their sign in
    /// front. Shaping the run with the GUI locale's CSS `direction: "rtl"` instead moves the
    /// neutral `-` behind the digits: the palette painted the sprite's `-23` as `23-` in Arabic
    /// and Hebrew. This checks the reference rule for every numeric block the motion palette
    /// fills from the sprite position (`motion_gotoxy`, `motion_glidesecstoxy`, `motion_setx`,
    /// `motion_sety`, `motion_changexby`, `motion_changeyby`) plus the plain `math_number` shadow
    /// that carries the value.
    #[test]
    fn negative_number_fields_keep_their_sign_in_rtl_locales() {
        // The value an RTL locale must never reorder.
        for value in ["-23", "-5", "-100.5"] {
            // `math_number` shadows hold the digits: upstream forces LTR for them.
            assert_eq!(
                block_field_direction("math_number", true),
                TextDirection::Ltr,
                "{value}: a math_number field must stay LTR"
            );
            // The same holds in an LTR locale.
            assert_eq!(
                block_field_direction("math_number", false),
                TextDirection::Ltr
            );
            // The value text itself keeps its leading minus; only the shaping direction changes.
            assert!(value.starts_with('-'));
            assert!(value.chars().skip(1).any(|c| c.is_ascii_digit()));
        }

        // Non-numeric fields inside an Arabic/Hebrew block are RTL (the field's plain embedding,
        // `scratch-blocks/core/field.js:645-646`), and LTR otherwise.
        for opcode in [
            "motion_gotoxy",
            "motion_glidesecstoxy",
            "motion_setx",
            "motion_sety",
            "motion_changexby",
            "motion_changeyby",
            "looks_sayforsecs",
            "data_setvariableto",
        ] {
            assert_eq!(block_field_direction(opcode, true), TextDirection::Rtl, "{opcode}");
            assert_eq!(block_field_direction(opcode, false), TextDirection::Ltr, "{opcode}");
        }

        // Block labels follow the block: RTL for an RTL locale, LTR for an LTR one.
        assert_eq!(block_field_label_direction(true), TextDirection::Rtl);
        assert_eq!(block_field_label_direction(false), TextDirection::Ltr);
    }

    /// End-to-end: the palette's `go to x: (…) y: (…)` block hands its number fields an LTR run
    /// in an RTL locale, so `-23`/`-5`/`-100.5` cannot be painted as `23-`/`5-`/`100.5-`.
    #[test]
    fn palette_motion_fields_shape_ltr_in_rtl_locales() {
        let _locale = rw_i18n::test_util::locale_guard("en");

        let workspace = Workspace::parse(
            r#"<xml>
            <block id="go" type="motion_gotoxy">
                <value name="X"><shadow id="sx" type="math_number"><field name="NUM">-23</field></shadow></value>
                <value name="Y"><shadow id="sy" type="math_number"><field name="NUM">-100.5</field></shadow></value>
            </block>
            <block id="setx" type="motion_setx">
                <value name="X"><shadow id="setx_num" type="math_number"><field name="NUM">-5</field></shadow></value>
            </block>
            </xml>"#,
        )
        .expect("valid test workspace XML");
        let ctx = Context::default();
        let theme = Theme::default();
        theme.install(&ctx);

        // `(direction, text)` for every run, keyed back to the deduplicated string table.
        let runs = |ctx: &Context| {
            let mut out = Vec::new();
            ctx.run_ui(egui::RawInput::default(), |ui| {
                let layout = Layout::build(
                    ui.ctx(),
                    &workspace,
                    &Definitions::new(),
                    Palette::new(&theme, false, false),
                    None,
                    |_, _| Vec::new(),
                );
                for run in &layout.text.runs {
                    out.push((
                        run.direction,
                        layout.text.unique_strings[run.string_id as usize].clone(),
                    ));
                }
            })
            .drop_without_applying_deltas();
            out
        };

        // Arabic is a right-to-left locale, so the labels inside the block go RTL while the number
        // fields keep upstream's LTR embedding.
        assert!(rw_i18n::set_locale_code("ar"));
        let arabic = runs(&ctx);
        for value in ["-23", "-5", "-100.5"] {
            let (direction, _) = arabic
                .iter()
                .find(|(_, text)| text == value)
                .unwrap_or_else(|| panic!("{value} run missing from the Arabic layout"));
            assert_eq!(
                *direction,
                TextDirection::Ltr,
                "{value} must shape LTR so the minus stays in front"
            );
        }
        assert!(
            arabic
                .iter()
                .any(|(direction, _)| *direction == TextDirection::Rtl),
            "the Arabic labels inside the block still shape RTL"
        );

        // English is left-to-right: every run is LTR.
        assert!(rw_i18n::set_locale_code("en"));
        for (direction, text) in runs(&ctx) {
            assert_eq!(
                direction,
                TextDirection::Ltr,
                "{text} must shape LTR in an LTR locale"
            );
        }
    }
    fn deferred_stack_xml(scripts: usize, chain: usize, comment_script: Option<usize>) -> String {
        let mut out = String::from(
            "<xml><variables><variable id=\"v\">count</variable></variables>",
        );
        for script in 0..scripts {
            let x = 40.0 + script as f32 * 2600.0;
            for index in 0..chain {
                let id = format!("s{script}_{index}");
                out.push_str(&format!(
                    "<block id=\"{id}\" type=\"data_setvariableto\"{}>",
                    if index == 0 {
                        format!(" x=\"{x}\" y=\"40\"")
                    } else {
                        String::new()
                    }
                ));
                if comment_script == Some(script) && index == 0 {
                    out.push_str(&format!(
                        "<comment id=\"c{script}\" x=\"{}\" y=\"40\" w=\"200\" h=\"100\">note</comment>",
                        x + 300.0
                    ));
                }
                out.push_str("<field name=\"VARIABLE\" id=\"v\">count</field>");
                if index + 1 < chain {
                    out.push_str("<next>");
                }
            }
            out.push_str("</block>");
            for _ in 1..chain {
                out.push_str("</next></block>");
            }
        }
        out.push_str("</xml>");
        out
    }

    fn build_deferred_in(
        ctx: &Context,
        workspace: &Workspace,
        definitions: &Definitions,
        palette: Palette,
        viewport: Rect,
    ) -> Layout {
        let mut out = None;
        ctx.run_ui(egui::RawInput::default(), |ui| {
            out = Some(Layout::build_with_flatten_deferred(
                ui.ctx(),
                workspace,
                definitions,
                palette,
                None,
                |_, _| Vec::new(),
                None,
                Flatten::CANONICAL,
                viewport,
            ));
        })
        .drop_without_applying_deltas();
        out.expect("deferred layout")
    }

    fn finish_deferred(
        layout: &mut Layout,
        ctx: &Context,
        workspace: &Workspace,
        definitions: &Definitions,
        palette: Palette,
        viewport: Rect,
    ) {
        let mut guard = 0;
        while layout.deferred_pending() {
            assert!(
                layout.advance_deferred(
                    ctx,
                    workspace,
                    definitions,
                    palette,
                    None,
                    viewport,
                    0.0,
                    |_, _| Vec::new(),
                ),
                "deferred work must make progress"
            );
            guard += 1;
            assert!(guard < 64, "deferred work did not finish");
        }
        assert!(!layout.deferred_pending());
    }

    fn assert_rect_near(a: Rect, b: Rect) {
        assert!(
            (a.min - b.min).length() < 1e-2 && (a.max - b.max).length() < 1e-2,
            "rect mismatch: {a:?} vs {b:?}"
        );
    }

    fn assert_layouts_equal(a: &Layout, b: &Layout) {
        assert_eq!(a.scripts.len(), b.scripts.len(), "script count");
        assert_eq!(a.block_index.len(), b.block_index.len(), "block index count");
        for (id, pos) in &b.block_index {
            assert_eq!(a.block_index.get(id), Some(pos), "block index for {id}");
        }
        for (sa, sb) in a.scripts.iter().zip(&b.scripts) {
            assert_eq!(sa.root, sb.root);
            assert!((sa.opacity - sb.opacity).abs() < 1e-4);
            assert_rect_near(sa.bounds, sb.bounds);
            assert_eq!(sa.blocks.len(), sb.blocks.len(), "blocks of {}", sa.root);
            assert_eq!(sa.chunks.len(), sb.chunks.len(), "chunks of {}", sa.root);
            for (ca, cb) in sa.chunks.iter().zip(&sb.chunks) {
                assert_eq!(ca.blocks, cb.blocks);
                assert_rect_near(ca.bounds, cb.bounds);
                assert_rect_near(ca.ink, cb.ink);
            }
            for (ba, bb) in sa.blocks.iter().zip(&sb.blocks) {
                assert_eq!(ba.id, bb.id);
                assert!((ba.at - bb.at).length() < 1e-3, "at of {}", ba.id);
                assert_rect_near(ba.bounds, bb.bounds);
                assert_rect_near(ba.ink, bb.ink);
                assert_eq!(ba.tertiary, bb.tertiary);
                assert_eq!(ba.measure.colors, bb.measure.colors);
                assert!(
                    (ba.measure.outline.size - bb.measure.outline.size).length() < 1e-3,
                    "outline size of {}",
                    ba.id
                );
                let ra = &a.text.runs[ba.run_range.clone()];
                let rb = &b.text.runs[bb.run_range.clone()];
                assert_eq!(ra.len(), rb.len(), "text runs of {}", ba.id);
                for (run_a, run_b) in ra.iter().zip(rb) {
                    assert_eq!(
                        a.text.unique_strings[run_a.string_id as usize],
                        b.text.unique_strings[run_b.string_id as usize]
                    );
                    assert!((run_a.world_pos - run_b.world_pos).length() < 1e-2);
                    assert_eq!(run_a.color, run_b.color);
                    assert_eq!(run_a.direction, run_b.direction);
                    assert!((run_a.world_advance - run_b.world_advance).abs() < 1e-2);
                }
                let ia = &a.fallback_images[ba.image_range.clone()];
                let ib = &b.fallback_images[bb.image_range.clone()];
                assert_eq!(ia.len(), ib.len());
                for (img_a, img_b) in ia.iter().zip(ib) {
                    assert_eq!(img_a.source, img_b.source);
                    assert_rect_near(img_a.rect, img_b.rect);
                    assert_eq!(img_a.flip_x, img_b.flip_x);
                }
            }
        }
    }

    #[test]
    fn deferred_scripts_materialize_to_the_same_layout_as_a_fresh_build() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let xml = large_workspace_xml(8, 12);
        let workspace = Workspace::parse(&xml).expect("valid workspace");
        let ctx = Context::default();
        let theme = Theme::new(Mode::Light, Accent::Red, BlockTheme::Three);
        theme.install(&ctx);
        let definitions = Definitions::new();
        let palette = Palette::new(&theme, false, false);
        let viewport = Rect::from_min_size(pos2(0.0, 0.0), vec2(800.0, 600.0));
        let mut layout =
            build_deferred_in(&ctx, &workspace, &definitions, palette, viewport);
        assert_eq!(layout.scripts.len(), 8);
        assert!(layout.deferred_pending());
        let pending = layout
            .scripts
            .iter()
            .filter(|script| script.chunks.is_empty() && !script.blocks.is_empty())
            .count();
        assert!(pending > 0, "some scripts must start as placeholders");

        // Every non-shadow block is still addressable and in the accessibility tree.
        let tree = crate::block_a11y::Tree::from_layout(&layout, &workspace);
        assert_eq!(tree.scripts.len(), 8);
        let tree_blocks: usize = tree
            .scripts
            .iter()
            .map(|node| node.blocks.len() + 1)
            .sum();
        let non_shadow = workspace
            .blocks
            .values()
            .filter(|block| !block.shadow)
            .count();
        assert_eq!(tree_blocks, non_shadow);
        for (id, block) in &workspace.blocks {
            if !block.shadow {
                assert!(layout.block(id).is_some(), "block {id} missing before catch-up");
            }
        }

        // Advancing with a tiny budget materializes at least one script and leaves work behind.
        assert!(layout.advance_deferred(
            &ctx,
            &workspace,
            &definitions,
            palette,
            None,
            viewport,
            0.000_001,
            |_, _| Vec::new(),
        ));
        assert!(layout.deferred_pending());
        finish_deferred(
            &mut layout,
            &ctx,
            &workspace,
            &definitions,
            palette,
            viewport,
        );

        let fresh = {
            let mut out = None;
            ctx.run_ui(egui::RawInput::default(), |ui| {
                out = Some(Layout::build_with_flatten(
                    ui.ctx(),
                    &workspace,
                    &definitions,
                    palette,
                    None,
                    |_, _| Vec::new(),
                    None,
                    Flatten::CANONICAL,
                ));
            })
            .drop_without_applying_deltas();
            out.expect("fresh layout")
        };
        assert_layouts_equal(&layout, &fresh);

        let world = Rect::from_min_size(pos2(0.0, 0.0), vec2(800.0, 600.0));
        layout.cover(world);
        while layout.cover_pending() {
            layout.prefetch(world, COVER_PREFETCH_BLOCKS);
        }
        assert!(!assert_matches_fresh(&layout, world, true));
    }

    #[test]
    fn deferred_layout_keeps_comments_anchored_and_sees_every_script() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let xml = deferred_stack_xml(3, 400, Some(2));
        let workspace = Workspace::parse(&xml).expect("valid workspace");
        let ctx = Context::default();
        let theme = Theme::new(Mode::Light, Accent::Red, BlockTheme::Three);
        theme.install(&ctx);
        let definitions = Definitions::new();
        let palette = Palette::new(&theme, false, false);
        let viewport = Rect::from_min_size(pos2(0.0, 0.0), vec2(800.0, 600.0));
        let layout = build_deferred_in(&ctx, &workspace, &definitions, palette, viewport);
        assert!(layout.deferred_pending());
        assert_eq!(layout.scripts.len(), 3);
        // Script 1 is far off-screen and deferred; script 2 has a comment, so it is built now.
        assert!(!layout.block("s1_0").unwrap().bounds.is_positive());
        assert!(layout.block("s2_0").unwrap().bounds.is_positive());
        let comment = workspace.comments.get("c2").expect("comment parsed");
        assert_eq!(comment.block.as_deref(), Some("s2_0"));
        let anchor = crate::Editor::comment_anchor(comment, &layout);
        let (rect, tertiary) = anchor.expect("attached comment keeps its block anchor");
        assert!(rect.is_positive());
        assert_ne!(tertiary, Color32::TRANSPARENT);

        // Search's building blocks (the script's block list) still contain every block.
        let tree = crate::block_a11y::Tree::from_layout(&layout, &workspace);
        assert_eq!(tree.scripts.len(), 3);
        assert_eq!(tree.scripts[1].blocks.len(), 399);
        assert_eq!(tree.scripts[1].root, "s1_0");
        for index in 0..400 {
            let id = format!("s1_{index}");
            assert!(layout.block(&id).is_some(), "pending block {id} missing");
        }
    }

    #[test]
    fn deferred_layout_survives_undo_and_theme_or_language_changes_in_the_middle() {
        let _locale = rw_i18n::test_util::locale_guard("en");
        let xml = large_workspace_xml(8, 12);
        let workspace = Workspace::parse(&xml).expect("valid workspace");
        let ctx = Context::default();
        let light = Theme::new(Mode::Light, Accent::Red, BlockTheme::Three);
        light.install(&ctx);
        let definitions = Definitions::new();
        let viewport = Rect::from_min_size(pos2(0.0, 0.0), vec2(800.0, 600.0));
        let palette = Palette::new(&light, false, false);

        // Edit the workspace and start catching up, then undo in the middle: the editor throws
        // the half-materialized layout away and builds a new deferred one for the restored state.
        let mut edited = workspace.clone();
        let root_id = workspace.roots[0].clone();
        edited.blocks.get_mut(&root_id).unwrap().at.x += 150.0;
        let mut interrupted = build_deferred_in(&ctx, &edited, &definitions, palette, viewport);
        assert!(interrupted.advance_deferred(
            &ctx,
            &edited,
            &definitions,
            palette,
            None,
            viewport,
            0.000_001,
            |_, _| Vec::new(),
        ));
        assert!(interrupted.deferred_pending());
        let mut restored = build_deferred_in(&ctx, &workspace, &definitions, palette, viewport);
        assert!(restored.deferred_pending());
        assert!(restored.advance_deferred(
            &ctx,
            &workspace,
            &definitions,
            palette,
            None,
            viewport,
            0.000_001,
            |_, _| Vec::new(),
        ));
        assert!(restored.deferred_pending());
        finish_deferred(
            &mut restored,
            &ctx,
            &workspace,
            &definitions,
            palette,
            viewport,
        );
        let fresh_light = {
            let mut out = None;
            ctx.run_ui(egui::RawInput::default(), |ui| {
                out = Some(Layout::build_with_flatten(
                    ui.ctx(),
                    &workspace,
                    &definitions,
                    palette,
                    None,
                    |_, _| Vec::new(),
                    None,
                    Flatten::CANONICAL,
                ));
            })
            .drop_without_applying_deltas();
            out.expect("fresh light layout")
        };
        assert_layouts_equal(&restored, &fresh_light);

        // Change language and theme while the first layout was still catching up: the old
        // pending layout is discarded and the new one catches up in the new locale/theme.
        assert!(rw_i18n::set_locale_code("ja"));
        let dark = Theme::new(Mode::Dark, Accent::Red, BlockTheme::Dark);
        dark.install(&ctx);
        let dark_palette = Palette::new(&dark, true, false);
        let mut switched = build_deferred_in(&ctx, &workspace, &definitions, dark_palette, viewport);
        assert!(switched.deferred_pending());
        assert!(switched.advance_deferred(
            &ctx,
            &workspace,
            &definitions,
            dark_palette,
            None,
            viewport,
            0.000_001,
            |_, _| Vec::new(),
        ));
        assert!(switched.deferred_pending());
        finish_deferred(
            &mut switched,
            &ctx,
            &workspace,
            &definitions,
            dark_palette,
            viewport,
        );
        let fresh_dark = {
            let mut out = None;
            ctx.run_ui(egui::RawInput::default(), |ui| {
                out = Some(Layout::build_with_flatten(
                    ui.ctx(),
                    &workspace,
                    &definitions,
                    dark_palette,
                    None,
                    |_, _| Vec::new(),
                    None,
                    Flatten::CANONICAL,
                ));
            })
            .drop_without_applying_deltas();
            out.expect("fresh dark layout")
        };
        assert_layouts_equal(&switched, &fresh_dark);
        assert!(
            switched
                .text
                .unique_strings
                .iter()
                .any(|text| text.chars().any(|c| !c.is_ascii())),
            "Japanese labels must be present after the language switch"
        );
    }

}
