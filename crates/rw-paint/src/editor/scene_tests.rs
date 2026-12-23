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
