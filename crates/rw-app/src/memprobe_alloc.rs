// Temporary global-allocation probe for the wasm editor memory investigation.

use std::alloc::{GlobalAlloc, Layout, System};

struct TrackingAllocator;

const LARGE_ALLOCATION: usize = 128 * 1024;

#[global_allocator]
static ALLOCATOR: TrackingAllocator = TrackingAllocator;

unsafe impl GlobalAlloc for TrackingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            rw_core::memprobe::account_alloc(layout.size());
            if layout.size() >= LARGE_ALLOCATION {
                rw_core::memprobe::record(
                    1,
                    layout.size() as u64,
                    ptr as usize as u64,
                    layout.align() as u64,
                );
            }
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        rw_core::memprobe::account_dealloc(layout.size());
        if layout.size() >= LARGE_ALLOCATION {
            rw_core::memprobe::record(
                2,
                layout.size() as u64,
                ptr as usize as u64,
                layout.align() as u64,
            );
        }
        unsafe { System.dealloc(ptr, layout) };
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new_ptr = unsafe { System.realloc(ptr, layout, new_size) };
        if !new_ptr.is_null() {
            rw_core::memprobe::account_realloc(layout.size(), new_size);
            if layout.size().max(new_size) >= LARGE_ALLOCATION {
                rw_core::memprobe::record(
                    3,
                    new_size as u64,
                    new_ptr as usize as u64,
                    layout.size() as u64,
                );
            }
        }
        new_ptr
    }
}

#[wasm_bindgen::prelude::wasm_bindgen]
pub fn memprobe_take() {
    let json = rw_core::memprobe::take_json();
    let Some(window) = web_sys::window() else {
        return;
    };
    let Ok(callback) = js_sys::Reflect::get(&window, &wasm_bindgen::JsValue::from_str("__rustwarpMemProbe")) else {
        return;
    };
    use wasm_bindgen::JsCast as _;
    let Ok(callback) = callback.dyn_into::<js_sys::Function>() else {
        return;
    };
    let _ = callback.call1(&window, &wasm_bindgen::JsValue::from_str(&json));
}
