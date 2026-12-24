use super::*;

fn check_against_full(editor: &Editor) {
    let Document::Vector(v) = &editor.document else { unreachable!() };
    let full = v.tree_with_fonts(&editor.project_fonts).unwrap();
    let scene = editor.scene.as_deref().unwrap();
    let bounds = vector::compute_scene_bounds(&full, v.items.len());
    assert_eq!(editor.scene_bounds.visual, bounds.visual);
    assert_eq!(editor.scene_bounds.geometry, bounds.geometry);
    assert_eq!(editor.scene_bounds.artwork, bounds.artwork);
    assert_eq!(editor.scene_bounds.supports_partial, bounds.supports_partial);
    assert_eq!(v.export(Some(scene)), v.export(Some(&full)));
    for (scale, x, y) in [(0.5, 0.0, 0.0), (1.375, -42.75, -31.25)] {
        let old = vector::render(&full, 192, 144, scale, x, y).unwrap();
        let new = vector::render(scene, 192, 144, scale, x, y).unwrap();
        assert!(old.data() == new.data(), "pixels changed at scale {scale}");
    }
}

fn editor_for(svg: &str) -> Editor {
    let mut editor = Editor::default();
    editor.document = Document::Vector(
        Vector::import(svg, (240.0, 180.0).into(), editor.board).unwrap(),
    );
    editor.invalidate();
    editor
}

#[test]
fn random_edits_match_full_scene_and_export() {
    for seed in [17_u32, 338, 4099] {
        let mut state = seed;
        let mut next = |n: usize| {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            (state >> 8) as usize % n
        };
        let mut svg = String::from("<svg xmlns='http://www.w3.org/2000/svg' width='480' height='360'>");
        for _ in 0..32 {
            svg.push_str(&format!(
                "<path d='M{} {}l{} 4 -6 24z' fill='#{:06x}' fill-opacity='.65' stroke='blue'/>",
                next(120), next(90), 10 + next(40), next(1 << 24),
            ));
        }
        svg.push_str("</svg>");
        let mut editor = editor_for(&svg);
        for _ in 0..60 {
            let op = next(9);
            if op == 7 && editor.can(Action::Undo) {
                editor.action(Action::Undo);
            } else if op == 8 && editor.can(Action::Redo) {
                editor.action(Action::Redo);
            } else {
                let before = editor.document.clone();
                let Document::Vector(v) = &mut editor.document else { unreachable!() };
                let n = v.items.len();
                let i = next(n);
                match op {
                    0 => v.items[i].apply_transform(Affine::translate((next(15) as f64 - 7.0, 3.25))),
                    1 => v.apply_property(&[i], "fill", &format!("#{:06x}", next(1 << 24))),
                    2 => v.set_outline_width(&[i], next(12) as f64),
                    3 => { v.order(&[i], next(2) == 1, next(2) == 1); }
                    4 if n > 2 => { v.group(&[i, (i + 1) % n]); }
                    5 if n > 2 => v.delete(&[i]),
                    _ => {
                        let paths = v.all_leaf_paths();
                        let path = &paths[next(paths.len())];
                        let (curve, _) = v.anchors_at_ref(path).unwrap();
                        let mut curve = curve.clone();
                        curve.elements_mut()[0] = kurbo::PathEl::MoveTo((next(100) as f64, 12.5).into());
                        v.replace_path_at(path, &curve);
                    }
                }
                editor.invalidate();
                editor.record_changed(before);
            }
            check_against_full(&editor);
        }
    }
}

#[test]
fn single_item_edit_rebuilds_one_tree_and_history_reuses_both_states() {
    for count in [100, 1000, 5000] {
        let shapes = "<rect width='4' height='5' fill='#cc3333'/>".repeat(count);
        let mut editor = editor_for(&format!(
            "<svg xmlns='http://www.w3.org/2000/svg' width='480' height='360'>{shapes}</svg>"
        ));
        editor.selection = Selection::Vector(vec![count / 2]);
        vector::counters::reset();
        editor.preview_style(ColorField::Fill, Paint::solid(Some(Color32::BLUE)));
        editor.commit_style();
        assert_eq!(vector::counters::ITEM_TREES.with(|c| c.get()), 1);
        assert_eq!(vector::counters::full_bounds(), 0);
        vector::counters::reset();
        editor.action(Action::Undo);
        assert!(editor.can(Action::Redo));
        editor.action(Action::Redo);
        assert_eq!(vector::counters::ITEM_TREES.with(|c| c.get()), 0);
        assert_eq!(vector::counters::full_bounds(), 0);
    }
}

#[test]
fn shared_paint_servers_clipping_and_blending_keep_layer_order() {
    let mut editor = editor_for(r##"<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360">
        <defs>
            <linearGradient id="g"><stop stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient>
            <clipPath id="c"><circle cx="52" cy="40" r="32"/></clipPath>
        </defs>
        <rect x="10" y="10" width="70" height="60" fill="url(#g)" clip-path="url(#c)"/>
        <g opacity=".6" style="mix-blend-mode:multiply">
            <circle cx="62" cy="42" r="30" fill="url(#g)" clip-path="url(#c)"/>
        </g>
        <rect x="40" y="40" width="40" height="52" fill="orange"/>
    </svg>"##);
    assert!(matches!(editor.scene.as_deref(), Some(RenderScene::Items(_))));
    check_against_full(&editor);
    vector::counters::reset();
    let Document::Vector(v) = &mut editor.document else { unreachable!() };
    v.items[0].apply_transform(Affine::translate((7.5, -9.0)));
    v.order(&[0], true, true);
    editor.invalidate();
    assert_eq!(vector::counters::ITEM_TREES.with(|c| c.get()), 1);
    check_against_full(&editor);
}

#[test]
fn dependent_documents_use_the_complete_tree() {
    for body in [
        "<style>rect + rect {fill:red}</style><rect width='10' height='10'/>",
        "<path id='p' d='M0 0H30V30Z'/><use href='#p' x='20'/>",
        "<g><defs><clipPath id='c'><circle r='40'/></clipPath></defs></g><rect clip-path='url(#c)' width='40' height='40'/>",
    ] {
        let editor = editor_for(&format!(
            "<svg xmlns='http://www.w3.org/2000/svg' width='480' height='360'>{body}</svg>"
        ));
        assert!(matches!(editor.scene.as_deref(), Some(RenderScene::Whole(_))));
        check_against_full(&editor);
    }
    let editor = editor_for("<svg xmlns='http://www.w3.org/2000/svg' width='480' height='360' opacity='.45'><rect width='20' height='20'/><circle r='16'/></svg>");
    assert!(matches!(editor.scene.as_deref(), Some(RenderScene::Whole(_))));
    check_against_full(&editor);
}

#[test]
fn typing_refreshes_one_item_and_font_changes_refresh_all_text() {
    let mut editor = editor_for("<svg xmlns='http://www.w3.org/2000/svg' width='480' height='360'>
        <text x='2' y='28' font-size='16'>First</text><rect width='12' height='16'/>
        <text x='2' y='54' font-size='18'>Second</text></svg>");
    assert!(editor.open_text_item(0));
    editor.text.as_mut().unwrap().text.push('!');
    vector::counters::reset();
    editor.update_text(1.0);
    assert_eq!(vector::counters::ITEM_TREES.with(|c| c.get()), 1);
    check_against_full(&editor);
    editor.commit_text();
    vector::counters::reset();
    editor.project_fonts = fonts::ProjectFonts::default();
    editor.invalidate();
    assert_eq!(vector::counters::ITEM_TREES.with(|c| c.get()), 2);
    check_against_full(&editor);
}

#[test]
fn drag_and_fill_skip_unmodified_layers() {
    let mut editor = editor_for("<svg xmlns='http://www.w3.org/2000/svg' width='480' height='360'>
        <rect x='10' y='10' width='20' height='20' fill='red'/>
        <rect x='54' y='10' width='20' height='20' fill='blue'/>
        <rect x='98' y='10' width='20' height='20' fill='green'/></svg>");
    editor.selection = Selection::Vector(vec![1]);
    let bounds = editor.selection_bounds().unwrap();
    let start = bounds.center();
    vector::counters::reset();
    editor.begin(start, GestureKind::Transform { handle: Handle::Move, bounds, last: start });
    editor.update_gesture(start + Vec2::new(13.0, 7.0), egui::Pos2::ZERO, egui::Modifiers::NONE);
    assert_eq!(vector::counters::ITEM_TREES.with(|c| c.get()), 0);
    editor.end_gesture();
    assert_eq!(vector::counters::ITEM_TREES.with(|c| c.get()), 1);
    check_against_full(&editor);
    vector::counters::reset();
    editor.mode = Mode::Fill;
    editor.fill = Paint::solid(Some(Color32::BLUE));
    editor.fill_at(Point::new(40.0, 40.0), false);
    assert_eq!(vector::counters::ITEM_TREES.with(|c| c.get()), 1);
    check_against_full(&editor);
}

#[test]
fn history_patches_only_the_removed_layer_and_handles_unpainted_changes() {
    let mut editor = editor_for("<svg xmlns='http://www.w3.org/2000/svg' width='480' height='360'>
        <rect width='100%' height='100%' fill='silver'/>
        <rect x='24' y='20' width='5%' height='20' fill='blue'/>
        <path d='M0 0L180 90' stroke-width='6' stroke='green'/>
    </svg>");
    check_against_full(&editor);
    let before = editor.document.clone();
    let removed = editor.scene_bounds.visual[1].unwrap();
    let Document::Vector(v) = &mut editor.document else { unreachable!() };
    v.delete(&[1]);
    editor.invalidate();
    editor.record_changed(before);
    let generation = editor.generation;
    editor.action(Action::Undo);
    let damage = editor.vector_damage.as_ref().unwrap();
    assert_eq!(damage.from_generation, generation);
    assert_eq!(damage.bounds, removed);
    check_against_full(&editor);

    // If no frame consumed that damage, the next command must not assume
    // the texture already shows the newly restored document.
    editor.action(Action::Redo);
    assert!(editor.vector_damage.is_none());
    check_against_full(&editor);
}

#[test]
fn boolean_results_replace_one_tree_and_restore_both_inputs_from_history() {
    use geometry::BooleanOp::{Subtract, Union};
    for operation in [Union, Subtract] {
        let mut editor = editor_for("<svg xmlns='http://www.w3.org/2000/svg' width='480' height='360'>
            <path d='M10 10h52v40h-52Z' fill='#cc3333'/>
            <path d='M30 20h55v40h-55Z' fill='#2244cc'/>
            <rect x='98' y='10' width='20' height='20' fill='green'/>
        </svg>");
        editor.selection = Selection::Vector(vec![0, 1]);
        let before = editor.document.clone();
        let action = Action::Boolean(operation);
        assert!(editor.can(action));
        vector::counters::reset();
        editor.action(action);
        assert_eq!(editor.scene_bounds.visual.len(), 2);
        assert_eq!(vector::counters::ITEM_TREES.with(|c| c.get()), 1);
        check_against_full(&editor);
        let after = editor.document.clone();
        vector::counters::reset();
        editor.action(Action::Undo);
        assert_eq!(editor.document, before);
        check_against_full(&editor);
        editor.action(Action::Redo);
        assert_eq!(editor.document, after);
        check_against_full(&editor);
        assert_eq!(vector::counters::ITEM_TREES.with(|c| c.get()), 0);
    }
}
