// CI only. Install the same marks on both revisions before compiling, so main
// needs no profiling hooks and the deployed wasm is unchanged.
import {readFileSync, writeFileSync} from 'node:fs';

for (const file of ['editor', 'canvas']) {
    const path = 'crates/rw-paint/src/' + file + '.rs';
    let source = readFileSync(path, 'utf8');
    function mark(needle, name, before = false) {
        if (source.split(needle).length !== 2) throw new Error('Expected a single ' + needle);
        const call = 'crate::editor::paint_mark("' + name + '");';
        source = source.replace(needle, before ? call + '\n' + needle : needle + '\n' + call);
    }
    if (file === 'editor') {
        source += `
pub(crate) fn paint_mark(name: &str) {
    use wasm_bindgen::{JsCast, JsValue};
    let global = js_sys::global();
    if let Ok(report) = js_sys::Reflect::get(&global, &JsValue::from_str("__paintMark"))
        && let Some(report) = report.dyn_ref::<js_sys::Function>()
    {
        let _ = report.call1(&global, &JsValue::from_str(name));
    }
}
`;
        mark('let result = bitmap::decode_data_url(&data_url).and_then(|bytes| {', 'decode', true);
        mark('if let Some(tree) = prebuilt_tree {', 'decoded');
        mark('fn rebuild_scene(&mut self) {', 'scene');
        mark('self.install_scene(scene);', 'installed');
        mark('let (svg, center) = vector.export(self.scene.as_deref());', 'export', true);
        mark('let (svg, center) = vector.export(self.scene.as_deref());', 'exported');
        mark('                (center, false)', 'queued', true);
    } else {
        mark('image(editor, ui, &painter, mapping);', 'canvas', true);
        mark('image(editor, ui, &painter, mapping);', 'painted');
        mark('if let Some(pixmap) = render_vector_artwork(', 'raster', true);
        mark('let used_size = [w as usize, h as usize];', 'texture');
        mark('let size = [x1 - x0, y1 - y0];', 'raster');
        mark('let image = ColorImage::from_rgba_premultiplied(size, pixmap.data());', 'texture', true);
    }
    writeFileSync(path, source);
}
