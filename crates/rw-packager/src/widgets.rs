//! Small CSS-faithful drawing helpers for the packager page.
//!
//! Derived from TurboWarp/packager 33ff9ff (MPL-2.0): `src/p4/Button.svelte`,
//! `Section.svelte`, `ResetButton.svelte`, `Progress.svelte`, `P4.svelte` and
//! `PackagerOptions.svelte` styles.
//! Changes: egui painting helpers with the exact upstream colours and dimensions.

use egui::{
    Align2, Color32, CornerRadius, CursorIcon, FontId, Id, Margin, Painter, Pos2, Rect, Response,
    Sense, Shadow, Stroke, StrokeKind, Ui, pos2, vec2,
};
use rw_theme::text::{self, Overflow, TextStyle};

/// Palette transcribed from the TurboWarp Packager page (`src/p4/P4.svelte`,
/// `PackagerOptions.svelte`, `Section.svelte`, `Button.svelte`).
#[derive(Clone, Copy, Debug)]
pub struct Colors {
    pub dark: bool,
    pub page: Color32,
    pub text: Color32,
    pub card: Color32,
    pub link: Color32,
    pub active_link: Color32,
    pub input_bg: Color32,
    pub input_fg: Color32,
    pub input_border: Color32,
    pub input_border_hover: Color32,
    pub placeholder: Color32,
    pub shadow: Shadow,
}

impl Colors {
    pub fn new(dark: bool) -> Self {
        Self {
            dark,
            // P4.svelte:20-31 (`:root` white/black, `[theme=dark]` #111/#eee).
            page: if dark {
                Color32::from_rgb(0x11, 0x11, 0x11)
            } else {
                Color32::WHITE
            },
            text: if dark {
                Color32::from_rgb(0xee, 0xee, 0xee)
            } else {
                Color32::BLACK
            },
            // Section.svelte:20-31 (`.card` #fff, dark #222).
            card: if dark {
                Color32::from_rgb(0x22, 0x22, 0x22)
            } else {
                Color32::WHITE
            },
            // P4.svelte:33-42 (`a` blue / #56b2ff, `a:active` red).
            link: if dark {
                Color32::from_rgb(0x56, 0xb2, 0xff)
            } else {
                Color32::from_rgb(0, 0, 0xee)
            },
            active_link: Color32::from_rgb(0xff, 0, 0),
            // P4.svelte:47-63 (inputs white / #333, border rgb(160,160,160) / #888,
            // hover rgb(30,30,30) / #bbb).
            input_bg: if dark {
                Color32::from_rgb(0x33, 0x33, 0x33)
            } else {
                Color32::WHITE
            },
            input_fg: if dark { Color32::WHITE } else { Color32::BLACK },
            input_border: if dark {
                Color32::from_rgb(0x88, 0x88, 0x88)
            } else {
                Color32::from_rgb(0xa0, 0xa0, 0xa0)
            },
            input_border_hover: if dark {
                Color32::from_rgb(0xbb, 0xbb, 0xbb)
            } else {
                Color32::from_rgb(0x1e, 0x1e, 0x1e)
            },
            // Chromium's default placeholder color (`#757575` light, `#b4b4b4` dark).
            placeholder: if dark {
                Color32::from_rgb(0xb4, 0xb4, 0xb4)
            } else {
                Color32::from_rgb(0x75, 0x75, 0x75)
            },
            // Section.svelte:28 (`box-shadow: 0 2px 0.5em 0.1em rgba(0,0,0,0.2)`).
            shadow: Shadow {
                offset: [0, 2],
                blur: 8,
                spread: 2,
                color: Color32::from_rgba_unmultiplied(0, 0, 0, 51),
            },
        }
    }

    pub fn heading(&self) -> TextStyle {
        TextStyle::gui(16.0).bold()
    }

    pub fn normal(&self) -> TextStyle {
        TextStyle::gui(16.0)
    }

    pub fn input_text(&self) -> TextStyle {
        // P4.svelte:75 (`input { font-size: 0.8em; }` over the 16px root).
        TextStyle::gui(12.8)
    }

    pub fn select_text(&self) -> TextStyle {
        // Blink's UA `select` font is 13.3333px.
        TextStyle::gui(13.333)
    }

    pub fn reset_hover(&self) -> Color32 {
        if self.dark {
            Color32::from_rgba_unmultiplied(255, 255, 255, 38)
        } else {
            Color32::from_rgba_unmultiplied(0, 0, 0, 38)
        }
    }

    pub fn reset_active(&self) -> Color32 {
        if self.dark {
            Color32::from_rgba_unmultiplied(255, 255, 255, 77)
        } else {
            Color32::from_rgba_unmultiplied(0, 0, 0, 77)
        }
    }
}

pub const H1: f32 = 32.0;
pub const H2: f32 = 24.0;
pub const H3: f32 = 18.72;

pub fn heading_style(level: u8) -> TextStyle {
    let size = match level {
        1 => H1,
        2 => H2,
        3 => H3,
        _ => 16.0,
    };
    TextStyle::gui(size).bold()
}

/// CSS flow with collapsing vertical margins.
pub struct Flow<'a> {
    pub ui: &'a mut Ui,
    pub width: f32,
    prev_bottom: f32,
    any: bool,
}

impl<'a> Flow<'a> {
    pub fn new(ui: &'a mut Ui, width: f32) -> Self {
        Self {
            ui,
            width,
            prev_bottom: 0.0,
            any: false,
        }
    }

    fn collapsed_gap(&self, top: f32) -> f32 {
        if self.any {
            self.prev_bottom.max(top)
        } else {
            top
        }
    }

    pub fn alloc(
        &mut self,
        margin_top: f32,
        margin_bottom: f32,
        height: f32,
        sense: Sense,
    ) -> (Rect, Response) {
        let gap = self.collapsed_gap(margin_top);
        if gap > 0.0 {
            self.ui.add_space(gap);
        }
        let (rect, response) = self
            .ui
            .allocate_exact_size(vec2(self.width, height.max(0.0)), sense);
        self.prev_bottom = margin_bottom;
        self.any = true;
        (rect, response)
    }

    /// Reserve a block whose height is implied by its content and let `add` draw into it.
    pub fn finish(&mut self) {
        if self.any && self.prev_bottom > 0.0 {
            self.ui.add_space(self.prev_bottom);
        }
        self.prev_bottom = 0.0;
    }

    pub fn skip_bottom_margin(&mut self) {
        self.prev_bottom = 0.0;
    }
}

pub fn wrap_layout(ui: &Ui, text: &str, style: TextStyle, width: f32) -> text::TextLayout {
    text::layout(ui.ctx(), text, style, Overflow::Wrap(width.max(1.0)))
}

pub fn paint_left(painter: &Painter, rect: Rect, layout: &text::TextLayout, color: Color32) {
    layout.paint(painter, rect.min, color);
}

pub fn paint_center(painter: &Painter, rect: Rect, layout: &text::TextLayout, color: Color32) {
    let pos = pos2(
        rect.center().x - layout.size.x / 2.0,
        rect.center().y - layout.size.y / 2.0,
    );
    layout.paint(painter, pos, color);
}

pub fn paint_right(painter: &Painter, rect: Rect, layout: &text::TextLayout, color: Color32) {
    let pos = pos2(
        rect.right() - layout.size.x,
        rect.center().y - layout.size.y / 2.0,
    );
    layout.paint(painter, pos, color);
}

/// One plain paragraph (CSS `p` margin is 12px outside the options component, 8px inside it).
pub fn paragraph(
    flow: &mut Flow<'_>,
    text: &str,
    color: Color32,
    margin: f32,
    italic: bool,
) -> Rect {
    let mut style = TextStyle::gui(16.0);
    if italic {
        style = style.italic();
    }
    let layout = wrap_layout(flow.ui, text, style, flow.width);
    let (rect, _) = flow.alloc(margin, margin, layout.size.y, Sense::hover());
    layout.paint(flow.ui.painter(), rect.min, color);
    rect
}

pub fn heading(
    flow: &mut Flow<'_>,
    text: &str,
    level: u8,
    color: Color32,
    margin_top: f32,
    margin_bottom: f32,
) -> Rect {
    let style = heading_style(level);
    let layout = wrap_layout(flow.ui, text, style, flow.width);
    let (rect, _) = flow.alloc(margin_top, margin_bottom, layout.size.y, Sense::hover());
    layout.paint(flow.ui.painter(), rect.min, color);
    rect
}

pub fn plain_line(
    flow: &mut Flow<'_>,
    text: &str,
    style: TextStyle,
    color: Color32,
    margin_top: f32,
    margin_bottom: f32,
    align_center: bool,
) -> Rect {
    let layout = wrap_layout(flow.ui, text, style, flow.width);
    let (rect, _) = flow.alloc(margin_top, margin_bottom, layout.size.y, Sense::hover());
    if align_center {
        paint_center(flow.ui.painter(), rect, &layout, color);
    } else {
        layout.paint(flow.ui.painter(), rect.min, color);
    }
    rect
}

/// CSS button (`Button.svelte:14-45`): 14px bold white, padding 8px 16px, radius 4px.
pub fn button_size(ui: &Ui, label: &str) -> egui::Vec2 {
    let style = TextStyle::gui(14.0).bold();
    let layout = text::layout(ui.ctx(), label, style, Overflow::Visible);
    vec2(layout.size.x + 32.0, (layout.size.y + 16.0).max(32.0))
}

pub fn button(
    ui: &mut Ui,
    rect: Rect,
    id: Id,
    label: &str,
    color: Color32,
    colors: &Colors,
) -> Response {
    let response = ui
        .interact(rect, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let painter = ui.painter();
    painter.rect_filled(rect, 4.0, color);
    if response.is_pointer_button_down_on() {
        // Button.svelte:36-44 (`.dimmer` rgba(0,0,0,0.25) while active).
        painter.rect_filled(rect, 4.0, Color32::from_rgba_unmultiplied(0, 0, 0, 64));
    }
    let style = TextStyle::gui(14.0).bold();
    let layout = text::layout(ui.ctx(), label, style, Overflow::Visible);
    let pos = pos2(
        rect.center().x - layout.size.x / 2.0,
        rect.center().y - layout.size.y / 2.0,
    );
    layout.paint(painter, pos, Color32::WHITE);
    let _ = colors;
    response
}

/// Paint a browser-style text input box and return the content rectangle.
pub fn paint_input_box(
    painter: &Painter,
    rect: Rect,
    colors: &Colors,
    invalid: bool,
    hovered: bool,
    focused: bool,
) -> Rect {
    let border = if invalid {
        Color32::from_rgb(255, 0, 0)
    } else if focused {
        if colors.dark {
            Color32::from_rgb(0xbb, 0xbb, 0xbb)
        } else {
            Color32::from_rgb(0x1e, 0x1e, 0x1e)
        }
    } else if hovered {
        colors.input_border_hover
    } else {
        colors.input_border
    };
    // P4.svelte:47-63 (padding 2px, 1px border, radius 2px, background/border colors).
    painter.rect(
        rect,
        2.0,
        colors.input_bg,
        Stroke::new(1.0, border),
        StrokeKind::Inside,
    );
    if invalid {
        // P4/PackagerOptions `input:invalid { outline: 2px solid red; }`.
        painter.rect_stroke(
            rect.expand(2.0),
            2.0,
            Stroke::new(2.0, Color32::from_rgb(255, 0, 0)),
            StrokeKind::Outside,
        );
    }
    Rect::from_min_max(rect.min + vec2(3.0, 3.0), rect.max - vec2(3.0, 3.0))
}

pub fn paint_scrollbar_background(_painter: &Painter, _rect: Rect) {}

pub fn paint_modal_backdrop(ctx: &egui::Context) {
    let painter = ctx.layer_painter(egui::LayerId::new(
        egui::Order::Foreground,
        Id::unique("packager-modal-backdrop"),
    ));
    // Modals.svelte:62-71 (rgba(0,0,0,0.75)).
    painter.rect_filled(
        ctx.content_rect(),
        0.0,
        Color32::from_rgba_unmultiplied(0, 0, 0, 191),
    );
}

pub fn card_shadow() -> Shadow {
    Colors::new(false).shadow
}

pub fn paint_checkbox(
    ui: &mut Ui,
    rect: Rect,
    id: Id,
    checked: bool,
    label: &str,
    colors: &Colors,
) -> Response {
    let response = ui
        .interact(rect, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    if label.is_empty() {
        // The caller registers the accessibility node (label + state).
    }
    draw_checkbox(ui.painter(), rect, checked, colors, response.hovered());
    response
}

pub fn draw_checkbox(painter: &Painter, rect: Rect, checked: bool, colors: &Colors, hovered: bool) {
    // Blink's native checkbox is 13x13 CSS px, radius 2px, `#0075FF` when checked.
    let radius = 2.0;
    if checked {
        let fill = if hovered && colors.dark {
            Color32::from_rgb(0x66, 0x9d, 0xf5)
        } else if hovered {
            Color32::from_rgb(0x00, 0x69, 0xe0)
        } else {
            Color32::from_rgb(0x00, 0x75, 0xff)
        };
        painter.rect_filled(rect, radius, fill);
        let stroke = Stroke::new(2.0, Color32::WHITE);
        let points = [
            pos2(rect.left() + 3.0, rect.top() + 6.8),
            pos2(rect.left() + 5.4, rect.top() + 9.2),
            pos2(rect.left() + 10.0, rect.top() + 4.0),
        ];
        painter.line_segment([points[0], points[1]], stroke);
        painter.line_segment([points[1], points[2]], stroke);
    } else {
        let fill = if colors.dark {
            Color32::from_rgb(0x3b, 0x3b, 0x3b)
        } else {
            Color32::WHITE
        };
        let border = if colors.dark {
            if hovered {
                Color32::from_rgb(0xa6, 0xa6, 0xa6)
            } else {
                Color32::from_rgb(0x85, 0x85, 0x85)
            }
        } else if hovered {
            Color32::from_rgb(0x4d, 0x4d, 0x4d)
        } else {
            Color32::from_rgb(0x76, 0x76, 0x76)
        };
        painter.rect_stroke(rect, radius, Stroke::new(1.0, border), StrokeKind::Inside);
        painter.rect_filled(rect.shrink(1.0), 1.0, fill);
    }
}

pub fn draw_radio(painter: &Painter, rect: Rect, checked: bool, colors: &Colors, hovered: bool) {
    let center = rect.center();
    let radius = rect.width().min(rect.height()) / 2.0;
    if checked {
        let fill = if hovered && colors.dark {
            Color32::from_rgb(0x66, 0x9d, 0xf5)
        } else if hovered {
            Color32::from_rgb(0x00, 0x69, 0xe0)
        } else {
            Color32::from_rgb(0x00, 0x75, 0xff)
        };
        painter.circle_filled(center, radius, fill);
        painter.circle_filled(center, radius * 0.42, Color32::WHITE);
    } else {
        let fill = if colors.dark {
            Color32::from_rgb(0x3b, 0x3b, 0x3b)
        } else {
            Color32::WHITE
        };
        let border = if colors.dark {
            if hovered {
                Color32::from_rgb(0xa6, 0xa6, 0xa6)
            } else {
                Color32::from_rgb(0x85, 0x85, 0x85)
            }
        } else if hovered {
            Color32::from_rgb(0x4d, 0x4d, 0x4d)
        } else {
            Color32::from_rgb(0x76, 0x76, 0x76)
        };
        painter.circle_filled(center, radius.max(1.0), fill);
        painter.circle_stroke(center, (radius - 0.5).max(0.5), Stroke::new(1.0, border));
    }
}

/// Native-looking select box. Width is the measured widest option plus Blink's arrow area.
pub fn select_width(ui: &Ui, options: &[(String, String)]) -> f32 {
    let style = Colors::new(false).select_text();
    let widest = options
        .iter()
        .map(|(_, label)| text::measure_width(ui.ctx(), label, style))
        .fold(0.0_f32, f32::max);
    (widest + 4.0 + 1.0 + 17.0 + 1.0).ceil()
}

pub fn paint_select(
    painter: &Painter,
    rect: Rect,
    options: &[(String, String)],
    selected: &str,
    colors: &Colors,
    hovered: bool,
) -> String {
    let border = if hovered {
        colors.input_border_hover
    } else {
        colors.input_border
    };
    painter.rect(
        rect,
        2.0,
        colors.input_bg,
        Stroke::new(1.0, border),
        StrokeKind::Inside,
    );
    let selected_label = options
        .iter()
        .find(|(value, _)| value == selected)
        .map(|(_, label)| label.as_str())
        .unwrap_or(selected);
    let style = colors.select_text();
    let layout = text::layout(painter.ctx(), selected_label, style, Overflow::Visible);
    let text_pos = pos2(rect.left() + 4.0, rect.center().y - layout.size.y / 2.0);
    layout.paint(painter, text_pos, colors.input_fg);
    // Blink's select arrow: a small dark chevron in a 17px box at the right edge.
    let cx = rect.right() - 1.0 - 8.5;
    let cy = rect.center().y;
    let arrow = if colors.dark {
        Color32::from_rgb(0xdd, 0xdd, 0xdd)
    } else {
        Color32::from_rgb(0x60, 0x60, 0x60)
    };
    painter.line_segment(
        [pos2(cx - 4.0, cy - 2.0), pos2(cx, cy + 2.0)],
        Stroke::new(1.5, arrow),
    );
    painter.line_segment(
        [pos2(cx, cy + 2.0), pos2(cx + 4.0, cy - 2.0)],
        Stroke::new(1.5, arrow),
    );
    selected_label.to_owned()
}

/// A reset button matching `ResetButton.svelte`: 26x26, 4px padding, radius 4px, reset.svg.
pub fn reset_button(ui: &mut Ui, rect: Rect, id: Id, colors: &Colors) -> Response {
    let response = ui
        .interact(rect, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    if response.is_pointer_button_down_on() {
        ui.painter().rect_filled(rect, 4.0, colors.reset_active());
    } else if response.hovered() {
        ui.painter().rect_filled(rect, 4.0, colors.reset_hover());
    }
    let icon_rect = rect.shrink(4.0);
    // `src/p4/reset.svg` from TurboWarp/packager (MPL-2.0); dark mode inverts it to white
    // (`[theme="dark"] img { filter: invert(100%); }`). Image::tint multiplies the source, so
    // the dark variant is a second copy of the SVG with `fill="#fff"`.
    let image = if colors.dark {
        egui::Image::from_bytes(
            "bytes://packager/reset-dark.svg",
            include_bytes!("../assets/reset-dark.svg").as_slice(),
        )
    } else {
        egui::Image::from_bytes(
            "bytes://packager/reset.svg",
            include_bytes!("../assets/reset.svg").as_slice(),
        )
    };
    ui.put(icon_rect, image.fit_to_exact_size(icon_rect.size()));
    response
}

/// Underline a clickable link run.
pub fn underline(painter: &Painter, rect: Rect, color: Color32, text_y_bottom: f32) {
    painter.line_segment(
        [
            pos2(rect.left(), text_y_bottom),
            pos2(rect.right(), text_y_bottom),
        ],
        Stroke::new(1.0, color),
    );
}

pub fn clickable_text(
    ui: &mut Ui,
    rect: Rect,
    id: Id,
    label: &str,
    style: TextStyle,
    colors: &Colors,
    _underlined: bool,
) -> Response {
    let response = ui
        .interact(rect, id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let color = if response.is_pointer_button_down_on() {
        colors.active_link
    } else {
        colors.link
    };
    let layout = text::layout(ui.ctx(), label, style, Overflow::Visible);
    layout.paint(
        ui.painter(),
        pos2(rect.left(), rect.center().y - layout.size.y / 2.0),
        color,
    );
    response
}
