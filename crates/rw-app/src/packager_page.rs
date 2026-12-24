use crate::a11y_host;
use crate::web_runner::{
    install_wasm_panic_hook, prime_gpu_pipeline, register_pagehide_destroy, web_options,
};

thread_local! {
    static ACTIVE_PACKAGER_RUNNER: std::cell::RefCell<Option<eframe::WebRunner>> = const { std::cell::RefCell::new(None) };
}

struct PackagerPageApp {
    page: rw_packager::PackagerPage,
}

impl PackagerPageApp {
    fn new(cc: &eframe::CreationContext<'_>) -> Self {
        // Only the bundled reset icon is an SVG. Installing just the SVG loader keeps the PNG
        // decoder used for image previews out of the generic image-loader stack.
        if !cc
            .egui_ctx
            .is_loader_installed(egui_extras::loaders::svg_loader::SvgLoader::ID)
        {
            cc.egui_ctx.add_image_loader(std::sync::Arc::new(
                egui_extras::loaders::svg_loader::SvgLoader::default(),
            ));
        }
        prime_gpu_pipeline(cc);
        rw_theme::text::set_cull_to_clip(&cc.egui_ctx, true);
        a11y_host::set_repaint_ctx(cc.egui_ctx.clone());
        rw_packager::set_repaint_hook(crate::repaint::request_repaint);
        a11y_host::reset();
        rw_theme::a11y::set_enabled(a11y_host::available());
        Self {
            page: rw_packager::PackagerPage::new(&cc.egui_ctx),
        }
    }
}

impl eframe::App for PackagerPageApp {
    fn persist_egui_memory(&self) -> bool {
        false
    }

    fn clear_color(&self, _visuals: &egui::Visuals) -> [f32; 4] {
        self.page.clear_color()
    }

    fn raw_input_hook(&mut self, _ctx: &egui::Context, input: &mut egui::RawInput) {
        a11y_host::inject_pending(input);
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        rw_theme::a11y::set_enabled(a11y_host::available());
        rw_theme::a11y::begin_frame();
        self.page.show(ui);
        a11y_host::sync_frame(&ctx);
    }
}

fn hide_packager_skeleton() {
    use wasm_bindgen::JsCast;
    let Some(window) = web_sys::window() else {
        return;
    };
    let Ok(callback) = js_sys::Reflect::get(
        &window,
        &wasm_bindgen::JsValue::from_str("__rustwarpPackagerFirstPass"),
    )
    .and_then(|value| value.dyn_into::<js_sys::Function>()) else {
        return;
    };
    let _ = callback.call0(&window);
}

/// パッケージャーページ (`packager.html`) 向けの軽量エントリポイント。
/// VM やステージレンダラーを起動せず、`egui_memory_ron` も永続化しない。
#[wasm_bindgen::prelude::wasm_bindgen]
pub async fn start_packager(canvas_id: String) -> Result<(), wasm_bindgen::JsValue> {
    use wasm_bindgen::JsCast;
    install_wasm_panic_hook();
    let canvas = web_sys::window()
        .and_then(|w| w.document())
        .and_then(|d| d.get_element_by_id(&canvas_id))
        .ok_or("canvas not found")?
        .dyn_into::<web_sys::HtmlCanvasElement>()?;
    let runner = eframe::WebRunner::new();
    ACTIVE_PACKAGER_RUNNER.with(|slot| {
        if let Some(prev) = slot.borrow_mut().replace(runner.clone()) {
            prev.destroy();
        }
    });
    register_pagehide_destroy(runner.clone());
    runner
        .start(
            canvas,
            web_options(),
            Box::new(|cc| {
                let app = PackagerPageApp::new(cc);
                let first_pass = std::sync::Arc::new(std::sync::Once::new());
                cc.egui_ctx.on_end_pass(
                    "packager first pass",
                    std::sync::Arc::new(move |_| {
                        first_pass.call_once(hide_packager_skeleton);
                    }),
                );
                cc.egui_ctx.request_repaint();
                Ok(Box::new(app))
            }),
        )
        .await
}

#[wasm_bindgen::prelude::wasm_bindgen]
pub async fn restart_packager(canvas_id: String) -> Result<(), wasm_bindgen::JsValue> {
    ACTIVE_PACKAGER_RUNNER.with(|slot| {
        if let Some(prev) = slot.borrow_mut().take() {
            prev.destroy();
        }
    });
    start_packager(canvas_id).await
}
