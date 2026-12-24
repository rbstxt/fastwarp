// Compiled only by UI Speed, in a dedicated test process on both revisions.
use super::*;
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            LIVE.fetch_add(layout.size(), Relaxed);
        }
        ptr
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

#[test]
#[ignore]
fn paint_history_memory() {
    let mut editor = Editor::default();
    editor.invalidate(); // warm up fonts before measuring retained heap
    let mut svg = String::from("<svg xmlns='http://www.w3.org/2000/svg' width='400' height='300'>");
    for i in 0..5000 {
        svg.push_str(&format!(
            "<rect x='{}' y='{}' width='3' height='5' fill='#cc3333'/>", i % 100 * 4, i / 100 * 6
        ));
    }
    svg.push_str("</svg>");
    let start = LIVE.load(Relaxed);
    editor.document = Document::Vector(Vector::import(&svg, (200., 150.).into(), editor.board).unwrap());
    let document = LIVE.load(Relaxed) - start;
    editor.invalidate();
    let mut retained = Vec::with_capacity(4);
    for step in 0..=50 {
        if step > 0 {
            // Keep ten extra snapshots beyond the editor's normal 40-step limit.
            editor.undo.push_back(Arc::new(editor.document.clone()));
            let Document::Vector(v) = &mut editor.document else { unreachable!() };
            v.items[step].apply_transform(Affine::translate((1., 2.)));
            editor.invalidate();
        }
        if matches!(step, 0 | 1 | 40 | 50) {
            retained.push((step, LIVE.load(Relaxed) - start));
        }
    }
    println!("paint-memory bytes document={document}, with scene and history={retained:?}");
    std::hint::black_box((&editor, &svg));
}
