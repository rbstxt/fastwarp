//! Pictures that come from the network (author avatars, project thumbnails).

use egui::{Image, Rect, Ui};

/// Paint `image` once it has loaded. Until then, and when it cannot be loaded, nothing is drawn, like an
/// `<img>` without alt text; egui on its own draws a spinner and a warning sign.
pub fn paint(ui: &Ui, image: Image<'_>, rect: Rect) {
    let image = image.show_loading_spinner(false);
    if image.load_for_size(ui.ctx(), rect.size()).is_ok() {
        image.paint_at(ui, rect);
    }
}

#[cfg(test)]
mod tests {
    use egui::load::{ImagePoll, SizeHint};

    /// A 1x1 lossless WebP.
    const WEBP: &[u8] = &[
        0x52, 0x49, 0x46, 0x46, 0x1a, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c,
        0x0d, 0, 0, 0, 0x2f, 0, 0, 0, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0,
    ];
    /// A 1x1 GIF.
    const GIF: &[u8] =
        b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff,\0\0\0\0\x01\0\x01\0\0\x02\x02D\x01\0;";

    #[test]
    fn avatars_in_every_format_scratch_serves_decode() {
        let ctx = egui::Context::default();
        egui_extras::install_image_loaders(&ctx);
        for (uri, bytes) in [("bytes://avatar-webp", WEBP), ("bytes://avatar-gif", GIF)] {
            ctx.include_bytes(uri, bytes);
            let size = (0..200)
                .find_map(|_| match ctx.try_load_image(uri, SizeHint::default()) {
                    Ok(ImagePoll::Ready { image }) => Some(image.size),
                    Ok(ImagePoll::Pending { .. }) => {
                        std::thread::sleep(std::time::Duration::from_millis(10));
                        None
                    }
                    Err(error) => panic!("{uri}: {error}"),
                })
                .expect("the image decodes");
            assert_eq!(size, [1, 1], "{uri}");
        }
    }
}
