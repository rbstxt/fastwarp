//! 「Load from your computer」のファイル選択。
//!
//! - native: no-op stub (the desktop app was removed; host builds keep compiling for tests)
//! - wasm32: ホストの `loadProjectFile` を呼ぶ（`.sb,.sb2,.sb3` とタイトル自動設定をホスト側で処理する）。

use rw_bridge::Runtime;

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn pick_and_load(_rt: &mut dyn Runtime) {}

/// 選択されたファイルのバイト列。互換性のためのスタブ（wasm32 はホスト側で直接ロードする）。
pub(crate) fn take_pending() -> Vec<Vec<u8>> {
    Vec::new()
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn pick_and_load(rt: &mut dyn Runtime) {
    rt.send(rw_core::Command::Raw {
        method: "loadProjectFile".into(),
        args_json: "[]".into(),
    });
}
