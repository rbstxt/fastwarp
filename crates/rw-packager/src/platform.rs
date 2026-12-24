//! Small browser integrations that are not part of `window.fastwarpPackager`.

#[cfg(target_arch = "wasm32")]
pub fn system_dark() -> bool {
    web_sys::window()
        .and_then(|window| {
            window
                .match_media("(prefers-color-scheme: dark)")
                .ok()
                .flatten()
        })
        .is_some_and(|query| query.matches())
}

#[cfg(not(target_arch = "wasm32"))]
pub fn system_dark() -> bool {
    false
}

pub fn initial_theme_preference() -> String {
    #[cfg(target_arch = "wasm32")]
    {
        if let Some(window) = web_sys::window()
            && let Ok(Some(storage)) = window.local_storage()
            && let Ok(Some(saved)) = storage.get_item("P4.theme")
            && matches!(saved.as_str(), "system" | "light" | "dark")
        {
            return saved;
        }
    }
    "system".into()
}

pub fn persist_theme(preference: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        if let Some(window) = web_sys::window()
            && let Ok(Some(storage)) = window.local_storage()
        {
            let _ = storage.set_item("P4.theme", preference);
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = preference;
    }
}

pub fn persist_locale(locale: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        if let Some(window) = web_sys::window()
            && let Ok(Some(storage)) = window.local_storage()
        {
            let _ = storage.set_item("P4.locale", locale);
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = locale;
    }
}

pub fn set_language(locale: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        if let Some(document) = web_sys::window().and_then(|window| window.document())
            && let Some(element) = document.document_element()
        {
            let _ = element.set_attribute("lang", locale);
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = locale;
    }
}

pub fn set_document_title(title: &str) {
    #[cfg(target_arch = "wasm32")]
    {
        if let Some(document) = web_sys::window().and_then(|window| window.document()) {
            document.set_title(title);
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = title;
    }
}

pub fn set_root_theme(dark: bool) {
    #[cfg(target_arch = "wasm32")]
    {
        if let Some(document) = web_sys::window().and_then(|window| window.document()) {
            if let Some(element) = document.document_element() {
                let _ = element.set_attribute("theme", if dark { "dark" } else { "light" });
            }
            if let Some(body) = document.body() {
                let _ = body
                    .style()
                    .set_property("background-color", if dark { "#111111" } else { "#ffffff" });
            }
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = dark;
    }
}
