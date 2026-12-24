//! A scene can be one SVG or an ordered list of independently parsed SVGs.
//! Render all roots into the same pixmap, with exactly the same device transform.
//! In particular, do not rasterize layers separately or rebase paths on their bounds.

use super::*;

pub(crate) trait SceneSource {
    fn item_tree(&self, index: usize) -> Option<(&usvg::Tree, usize)>;
    fn item_node(&self, index: usize) -> Option<&usvg::Node> {
        let (tree, annotation) = self.item_tree(index)?;
        svg_node(tree, annotation)
    }
    fn visual_bounds(&self, count: usize) -> Vec<Option<Rect>>;
    fn draw(&self, transform: tiny_skia::Transform, target: &mut tiny_skia::PixmapMut<'_>);
}

impl SceneSource for usvg::Tree {
    fn item_tree(&self, index: usize) -> Option<(&usvg::Tree, usize)> {
        Some((self, index))
    }

    fn visual_bounds(&self, count: usize) -> Vec<Option<Rect>> {
        collect_visual_bounds(self, count)
    }

    fn draw(&self, transform: tiny_skia::Transform, target: &mut tiny_skia::PixmapMut<'_>) {
        resvg::render(self, transform, target);
    }
}

#[derive(Debug)]
pub(crate) struct Part {
    tree: usvg::Tree,
    board: Rect,
    resources: Arc<[Element]>,
    visual: Option<Rect>,
    geometry: Option<Rect>,
    partial: bool,
    text: Option<TextState>,
}

#[derive(Debug)]
struct TextState {
    project: Arc<()>,
    #[cfg(target_arch = "wasm32")]
    browser: (usize, usize),
}

impl TextState {
    fn new(project: &fonts::ProjectFonts) -> Self {
        Self {
            project: project.identity.clone(),
            #[cfg(target_arch = "wasm32")]
            browser: text_raster::font_state(),
        }
    }

    fn matches(&self, other: &Self) -> bool {
        #[cfg(target_arch = "wasm32")]
        if self.browser != other.browser {
            return false;
        }
        Arc::ptr_eq(&self.project, &other.project)
    }
}

pub(crate) enum RenderScene {
    Whole(usvg::Tree),
    Items(Vec<Arc<Part>>),
}

impl SceneSource for RenderScene {
    fn item_tree(&self, index: usize) -> Option<(&usvg::Tree, usize)> {
        match self {
            Self::Whole(tree) => tree.item_tree(index),
            Self::Items(parts) => {
                let part = parts.get(index)?;
                Some((&part.tree, 0))
            }
        }
    }

    fn visual_bounds(&self, count: usize) -> Vec<Option<Rect>> {
        match self {
            Self::Whole(tree) => tree.visual_bounds(count),
            Self::Items(parts) => parts.iter().map(|p| p.visual).collect(),
        }
    }

    fn draw(&self, transform: tiny_skia::Transform, target: &mut tiny_skia::PixmapMut<'_>) {
        match self {
            Self::Whole(tree) => tree.draw(transform, target),
            Self::Items(parts) => {
                // Most paths do not touch a small texture patch. The bounds
                // already include strokes. Leave extra room for antialiasing
                // and keep isolated layers on the unculled rendering path.
                let clip = (transform.kx == 0.0 && transform.ky == 0.0
                    && transform.sx > 0.0 && transform.sy > 0.0).then(|| {
                    let [sx, sy, x, y] = [transform.sx, transform.sy, transform.tx, transform.ty]
                        .map(f64::from);
                    Rect::new(
                        (-2.0 - x) / sx, (-2.0 - y) / sy,
                        (f64::from(target.width()) + 2.0 - x) / sx,
                        (f64::from(target.height()) + 2.0 - y) / sy,
                    )
                });
                for part in parts {
                    if part.partial && let (Some(clip), Some(bounds)) = (clip, part.visual)
                        && clip.intersect(bounds).is_zero_area()
                    {
                        continue;
                    }
                    part.tree.draw(transform, target);
                }
            }
        }
    }
}

impl RenderScene {
    pub(crate) fn bounds(&self, count: usize) -> SceneBounds {
        match self {
            Self::Whole(tree) => compute_scene_bounds(tree, count),
            Self::Items(parts) => SceneBounds {
                visual: self.visual_bounds(count),
                geometry: parts.iter().map(|p| p.geometry).collect(),
                artwork: union_bounds(parts.iter().filter_map(|p| p.visual)),
                supports_partial: parts.iter().all(|p| p.partial),
            },
        }
    }

    /// Adding/removing a layer shifts indices but does not damage the
    /// unchanged layers above or below it. Include both extents on a move.
    pub(crate) fn changed_bounds(&self, previous: &Self) -> Option<Rect> {
        let (Self::Items(old), Self::Items(new)) = (previous, self) else { return None };
        let prefix = old.iter().zip(new).take_while(|(a, b)| Arc::ptr_eq(a, b)).count();
        let (old, new) = (&old[prefix..], &new[prefix..]);
        let suffix = old.iter().rev().zip(new.iter().rev())
            .take_while(|(a, b)| Arc::ptr_eq(a, b)).count();
        union_bounds(old[..old.len() - suffix].iter()
            .chain(&new[..new.len() - suffix]).filter_map(|p| p.visual))
    }

    pub(crate) fn subset(&self, indices: &[usize]) -> Option<Self> {
        let Self::Items(parts) = self else { return None };
        indices.iter().map(|&i| parts.get(i).cloned()).collect::<Option<Vec<_>>>().map(Self::Items)
    }
}

/// Keep only the current viewport's projected text. History holds the unprojected
/// parts, never a second series of large device-resolution images.
#[cfg(target_arch = "wasm32")]
pub(crate) struct ViewportCache {
    transform: Affine,
    clip: Rect,
    fonts: TextState,
    database: Arc<usvg::fontdb::Database>,
    projected: std::collections::HashMap<usize, (std::sync::Weak<Part>, Arc<Part>)>,
}

// A stylesheet, <use>, textPath or a definition nested in a drawable group can
// make one item's rendering depend on another. Top-level defs are replayed with
// the item that uses them. Isolation inside an item is preserved by resvg.
fn local(node: &Element, in_defs: bool) -> bool {
    !matches!(node.tag.as_str(), "use" | "style" | "textPath")
        && (in_defs || !resource(&node.tag))
        && !node.get("id").is_some_and(|id| id.starts_with("rw_Paint_Item_"))
        && node.children.iter().all(|c| match c {
            Content::Text(_) => true,
            Content::Element(child) => local(child, in_defs),
        })
}

/// Reuse the SVG envelope and allocation across the whole batch. Adjacent
/// imported shapes usually have the same placement. Each private tree has
/// exactly one annotated item, so its id never depends on z-order.
struct PartBuilder<'a> {
    project: &'a fonts::ProjectFonts,
    options: usvg::Options<'static>,
    svg: String,
    header: usize,
    placement: Option<(Affine, usize)>,
}

impl<'a> PartBuilder<'a> {
    fn new(board: Rect, project: &'a fonts::ProjectFonts) -> Self {
        let mut svg = String::with_capacity(384);
        // usvg resolves the default 100% width and height from the viewBox.
        let _ = write!(svg,
            r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 {} {}">"#,
            format_num(board.width()), format_num(board.height()),
        );
        Self {
            project,
            options: fonts::svg_options_with_crisp(project, false),
            header: svg.len(),
            svg,
            placement: None,
        }
    }

    fn tree(
        &mut self,
        item: &Item,
        resources: &[Element],
        viewport: Option<(Affine, Rect)>,
    ) -> Result<usvg::Tree, String> {
        #[cfg(test)]
        counters::ITEM_TREES.with(|c| c.set(c.get() + 1));
        let svg = &mut self.svg;
        if let Some((transform, len)) = self.placement
            && transform == item.transform && resources.is_empty()
        {
            svg.truncate(len);
        } else {
            svg.truncate(self.header);
            for resource in resources {
                resource.write(svg);
            }
            let _ = write!(svg, r#"<g id="rw_Paint_Item_0" transform="{}">"#, matrix(item.transform));
            self.placement = resources.is_empty().then_some((item.transform, svg.len()));
        }
        #[cfg(target_arch = "wasm32")]
        item.node.write_for_render(
            svg, resources, self.project,
            viewport.map(|(world, clip)| (world * item.transform, clip)),
        );
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = viewport;
            item.node.write(svg);
        }
        svg.push_str("</g></svg>");
        let xml = parse_svg_with_depth_limit(svg, MAX_SVG_DEPTH + 4)?;
        usvg::Tree::from_xmltree(&xml, &self.options).map_err(|e| e.to_string())
    }

    fn build(
        &mut self,
        item: &Item,
        board: Rect,
        resources: Arc<[Element]>,
    ) -> Result<Arc<Part>, String> {
        let tree = self.tree(item, &resources, None)?;
        Ok(Arc::new(Part {
            board,
            resources,
            visual: visual_bounds(&tree, 0),
            geometry: geometry_bounds(&tree, 0),
            partial: supports_partial_render(&tree),
            text: Vector::has_text(&item.node).then(|| TextState::new(self.project)),
            tree,
        }))
    }
}

impl Vector {
    /// Style and text edits preserve item positions. Update the installed slots
    /// directly. Structural edits and resource changes use render_scene instead.
    pub(crate) fn update_properties(
        &mut self,
        scene: &mut RenderScene,
        bounds: &mut SceneBounds,
        indices: &[usize],
        project: &fonts::ProjectFonts,
    ) -> bool {
        let RenderScene::Items(parts) = scene else { return false };
        if !self.resources.is_empty() || parts.len() != self.items.len() {
            return false;
        }
        let mut builder = PartBuilder::new(self.board, project);
        let mut shrink = false;
        for &i in indices {
            let Some(old) = parts.get(i) else { return false };
            if !old.resources.is_empty() || !local(&self.items[i].node, false) {
                return false;
            }
            let Ok(part) = builder.build(&self.items[i], self.board, old.resources.clone()) else {
                return false;
            };
            self.items[i].rendered = Some(part.clone());
            if old.partial != part.partial || old.text.is_some() != part.text.is_some() {
                return false;
            }
            if old.visual != part.visual {
                if let (Some(old), Some(art)) = (old.visual, bounds.artwork) {
                    shrink |= old.x0 == art.x0 || old.y0 == art.y0 || old.x1 == art.x1 || old.y1 == art.y1;
                }
                if let Some(next) = part.visual {
                    bounds.artwork = Some(bounds.artwork.map_or(next, |art| art.union(next)));
                }
            }
            bounds.visual[i] = part.visual;
            bounds.geometry[i] = part.geometry;
            parts[i] = part;
        }
        if shrink {
            bounds.artwork = union_bounds(bounds.visual.iter().copied().flatten());
        }
        true
    }

    pub(crate) fn render_scene(&mut self, project: &fonts::ProjectFonts) -> Result<RenderScene, String> {
        if !self.root_attrs.is_empty()
            || !self.resources.iter().all(|r| local(r, true))
            || self.items.iter().any(|i| i.rendered.is_none() && !local(&i.node, false))
        {
            return self.tree_with_fonts(project).map(RenderScene::Whole);
        }

        let mut builder = PartBuilder::new(self.board, project);
        let text = TextState::new(project);
        let mut parts = Vec::with_capacity(self.items.len());
        let mut definitions = Definitions::new(&self.resources, &self.items);
        for index in 0..self.items.len() {
            let item = &self.items[index];
            let resources = definitions.for_item(item);
            if let Some(p) = &item.rendered
                && p.board == self.board
                && Arc::ptr_eq(&p.resources, &resources)
                && p.text.as_ref().is_none_or(|old| {
                    old.matches(&text) && Arc::ptr_eq(p.tree.fontdb(), &builder.options.fontdb)
                })
            {
                parts.push(p.clone());
                continue;
            }
            let part = builder.build(item, self.board, resources)?;
            self.items[index].rendered = Some(part.clone());
            parts.push(part);
        }
        Ok(RenderScene::Items(parts))
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) fn viewport_scene(
        &self,
        scene: &RenderScene,
        cache: &mut Option<ViewportCache>,
        project: &fonts::ProjectFonts,
        world_to_pixel: Affine,
        width: u32,
        height: u32,
    ) -> Option<RenderScene> {
        let RenderScene::Items(parts) = scene else {
            *cache = None;
            return self.viewport_tree(project, world_to_pixel, width, height).map(RenderScene::Whole);
        };
        let clip = Rect::new(0.0, 0.0, width.into(), height.into());
        let mut builder = PartBuilder::new(self.board, project);
        let fonts = TextState::new(project);
        let previous = cache.take().filter(|old| {
            old.transform == world_to_pixel && old.clip == clip && old.fonts.matches(&fonts)
                && Arc::ptr_eq(&old.database, &builder.options.fontdb)
        });
        let mut projected = std::collections::HashMap::new();
        let mut viewport = parts.clone();
        for (index, p) in parts.iter().enumerate() {
            if p.text.is_none() {
                continue;
            }
            let source = Arc::downgrade(p);
            let part = if let Some((key, cached)) = previous.as_ref()
                .and_then(|old| old.projected.get(&index))
                && key.ptr_eq(&source)
            {
                cached.clone()
            } else {
                let tree = builder.tree(
                    &self.items[index], &p.resources, Some((world_to_pixel, clip)),
                ).ok()?;
                Arc::new(Part {
                    tree, resources: p.resources.clone(), board: p.board,
                    visual: p.visual, geometry: p.geometry, partial: p.partial, text: None,
                })
            };
            projected.insert(index, (source, part.clone()));
            viewport[index] = part;
        }
        *cache = Some(ViewportCache {
            transform: world_to_pixel, clip, fonts, database: builder.options.fontdb, projected,
        });
        Some(RenderScene::Items(viewport))
    }
}

// Generated gradients are independent. Index them once so that neither initial
// load nor edits serialize thousands of unrelated stops into each item's SVG.
// Preserve the entire definition graph for imported chains, clips and masks.
struct Definitions<'a> {
    source: &'a [Element],
    gradients: Option<std::collections::HashMap<&'a str, &'a Element>>,
    all: Option<Arc<[Element]>>,
    empty: Arc<[Element]>,
}

impl<'a> Definitions<'a> {
    fn new(source: &'a [Element], items: &[Item]) -> Self {
        let gradients = source.iter().map(|r| {
            let id = r.get("id")?;
            (matches!(r.tag.as_str(), "linearGradient" | "radialGradient")
                && !r.attrs.iter().any(|(name, _)| name.ends_with("href"))
                && r.children.iter().all(|c| matches!(c, Content::Element(e) if e.tag == "stop")))
                .then_some((id, r))
        }).collect::<Option<std::collections::HashMap<_, _>>>()
            .filter(|map| map.len() == source.len());
        let all = if gradients.is_none() {
            items.iter().find_map(|i| i.rendered.as_ref())
                .map(|p| &p.resources)
                .filter(|r| r.as_ref() == source)
                .cloned()
        } else {
            None
        };
        Self { source, gradients, all, empty: Arc::from([]) }
    }

    fn for_item(&mut self, item: &Item) -> Arc<[Element]> {
        let old = item.rendered.as_ref().map(|p| &p.resources);
        if self.source.is_empty() {
            return old.filter(|r| r.is_empty()).unwrap_or(&self.empty).clone();
        }
        if let Some(gradients) = &self.gradients {
            let mut ids = HashSet::new();
            item.node.collect_url_refs(&mut ids);
            let mut refs: Vec<_> = ids.iter().filter_map(|id| gradients.get(id.as_str()).copied()).collect();
            refs.sort_unstable_by_key(|r| r.get("id"));
            if let Some(old) = old && old.iter().eq(refs.iter().copied()) {
                return old.clone();
            }
            return refs.into_iter().cloned().collect();
        }
        let all = self.all.get_or_insert_with(|| {
            old.filter(|r| r.as_ref() == self.source).cloned().unwrap_or_else(|| self.source.into())
        });
        all.clone()
    }
}
