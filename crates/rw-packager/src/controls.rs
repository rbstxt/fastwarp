//! Inline rows and rich text shared by the packager cards.
//!
//! Derived from TurboWarp/packager 33ff9ff (MPL-2.0): `src/p4/ComplexMessage.svelte`,
//! `LearnMore.svelte`, `ImageInput.svelte`, `ColorPicker.svelte` and the inline form
//! rules in `PackagerOptions.svelte` / `SelectProject.svelte`.
//! Changes: reimplemented for egui with browser-like form controls and a11y mirror hooks.

use std::collections::HashMap;

use egui::{
    Color32, CornerRadius, CursorIcon, Id, Rect, Response, Sense, Stroke, StrokeKind, Ui, pos2,
    vec2,
};
use rw_theme::text::{self, Overflow, TextStyle};

use crate::widgets::{Colors, Flow, draw_checkbox, draw_radio, paint_select, select_width};

/// CSS `input` box height: 12.8px text line + 2px padding top/bottom + 1px border top/bottom.
pub const INPUT_HEIGHT: f32 = 21.0;
pub const SELECT_HEIGHT: f32 = 20.0;
/// Padding and border that CSS adds to the declared `width` of an input.
pub const INPUT_CHROME: f32 = 6.0;
pub const COLOR_INPUT_WIDTH: f32 = 50.0;
pub const COLOR_INPUT_HEIGHT: f32 = 27.0;
pub const TEXTAREA_HEIGHT: f32 = 150.0;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum BoxKind {
    Text,
    Number,
    Multiline,
}

/// Draw the focused/hover outline and the editable text itself.
#[allow(clippy::too_many_arguments)]
pub fn draw_box_input(
    ui: &mut Ui,
    rect: Rect,
    colors: &Colors,
    value: &mut String,
    placeholder: &str,
    invalid: bool,
    id: Id,
    a11y_id: &str,
    a11y_name: &str,
    kind: BoxKind,
) -> Response {
    let focused_before = ui.memory(|memory| memory.has_focus(id));
    let hovered = ui.rect_contains_pointer(rect);
    let painter = ui.painter();
    painter.rect(
        rect,
        2.0,
        colors.input_bg,
        Stroke::new(
            1.0,
            if invalid {
                Color32::from_rgb(255, 0, 0)
            } else if focused_before {
                colors.input_border_hover
            } else if hovered {
                colors.input_border_hover
            } else {
                colors.input_border
            },
        ),
        StrokeKind::Inside,
    );
    if invalid {
        // PackagerOptions.svelte:305-307 (`input:invalid { outline: 2px solid red; }`).
        painter.rect_stroke(
            rect.expand(2.0),
            2.0,
            Stroke::new(2.0, Color32::from_rgb(255, 0, 0)),
            StrokeKind::Outside,
        );
    }
    let number_extra = if kind == BoxKind::Number { 14.0 } else { 0.0 };
    // A single line is centred in the whole height: a line box taller than its content box would
    // hang out of the bottom, and lose the lower part of its letters.
    let pad_y = if kind == BoxKind::Multiline { 3.0 } else { 0.0 };
    let content = Rect::from_min_max(
        rect.min + vec2(3.0, pad_y),
        pos2(rect.right() - 3.0 - number_extra, rect.bottom() - pad_y),
    );
    if kind == BoxKind::Number && (hovered || focused_before) {
        // Blink shows its spin buttons under the pointer or with focus: 13px wide, 2px from the inner edge, two small chevrons.
        let cx = rect.right() - 9.0;
        let cy = rect.center().y;
        let arrow = if colors.dark {
            Color32::from_rgb(0x99, 0x99, 0x99)
        } else {
            Color32::from_rgb(0x66, 0x66, 0x66)
        };
        let stroke = Stroke::new(1.0, arrow);
        ui.painter()
            .line_segment([pos2(cx - 3.0, cy - 2.5), pos2(cx, cy - 5.5)], stroke);
        ui.painter()
            .line_segment([pos2(cx, cy - 5.5), pos2(cx + 3.0, cy - 2.5)], stroke);
        ui.painter()
            .line_segment([pos2(cx - 3.0, cy + 2.5), pos2(cx, cy + 5.5)], stroke);
        ui.painter()
            .line_segment([pos2(cx, cy + 5.5), pos2(cx + 3.0, cy + 2.5)], stroke);
    }
    let style = if kind == BoxKind::Multiline {
        TextStyle::gui(13.333)
    } else {
        colors.input_text()
    };
    let response = ui.add(
        rw_theme::TextInput::unframed(value, content, style, colors.input_fg)
            .id(id)
            .hint_text(placeholder)
            .hint_color(colors.placeholder)
            .hint_alpha(1.0)
            .hint_when_focused()
            .clip_overflow()
            .multiline_mode(kind == BoxKind::Multiline)
            .background(colors.input_bg),
    );
    if rw_theme::a11y::enabled() {
        rw_theme::a11y::textbox(
            ui.ctx(),
            a11y_id,
            a11y_name,
            value.as_str(),
            rect,
            response.has_focus(),
        );
    }
    response
}

/// Label followed by a text or number input in inline CSS flow.
#[allow(clippy::too_many_arguments)]
pub fn text_row(
    flow: &mut Flow<'_>,
    margin_top: f32,
    margin_bottom: f32,
    label: &str,
    value: &mut String,
    input_width: f32,
    placeholder: &str,
    invalid: bool,
    id: &str,
    kind: BoxKind,
    help: Option<(&str, &str)>,
    colors: &Colors,
) -> bool {
    let style = colors.normal();
    let width = flow.width;
    let input_width = (input_width + INPUT_CHROME).min(width);
    let label_layout = if label.is_empty() {
        None
    } else {
        Some(text::layout(
            flow.ui.ctx(),
            label,
            style,
            Overflow::Wrap(width.max(1.0)),
        ))
    };
    let line_h = text::measure(flow.ui.ctx(), "Mg", style).y;
    let space_w = text::measure_width(flow.ui.ctx(), " ", style);
    let last = label_layout
        .as_ref()
        .and_then(|layout| layout.lines.last())
        .map(|line| (line.width, line.height));
    // LearnMore.svelte renders "(?)" and keeps the localized label as its title / ARIA name.
    let help_layout =
        help.map(|(_, _)| text::layout(flow.ui.ctx(), "(?)", style, Overflow::Visible));
    let help_w = help_layout.as_ref().map_or(0.0, |layout| layout.size.x);
    let same_line = match last {
        Some((w, _)) => w + space_w + input_width <= width,
        None => true,
    };
    let (label_h, input_y, input_x) = match (&label_layout, last) {
        (Some(layout), Some((w, lh))) if same_line => {
            let top = layout.size.y - lh;
            (
                top + lh.max(INPUT_HEIGHT),
                top + (lh - INPUT_HEIGHT) / 2.0,
                w + space_w,
            )
        }
        (Some(layout), _) => (layout.size.y + INPUT_HEIGHT, layout.size.y, 0.0),
        (None, _) => (INPUT_HEIGHT, 0.0, 0.0),
    };
    let input_x = input_x.min(width - input_width).max(0.0);
    let help_same_line = help_layout.as_ref().is_some_and(|_| {
        let input_right = input_x + input_width;
        (input_right + space_w + help_w <= width)
            && (input_right + space_w + help_w
                <= last.map_or(width, |(w, _)| w + space_w + input_width + space_w + help_w))
    });
    let row_h = label_h
        + if help_layout.is_some() && !help_same_line {
            line_h
        } else {
            0.0
        };
    let (rect, _) = flow.alloc(margin_top, margin_bottom, row_h, Sense::hover());
    if let Some(layout) = &label_layout {
        layout.paint(flow.ui.painter(), rect.min, colors.text);
    }
    let input_rect = Rect::from_min_size(
        pos2(rect.left() + input_x, rect.top() + input_y),
        vec2(input_width, INPUT_HEIGHT),
    );
    let field_id = flow.ui.make_persistent_id(("packager.input", id));
    let response = draw_box_input(
        flow.ui,
        input_rect,
        colors,
        value,
        placeholder,
        invalid,
        field_id,
        id,
        label,
        kind,
    );
    if let (Some((href, help_label)), Some(help_layout)) = (help, &help_layout) {
        let (hx, hy) = if help_same_line {
            (
                input_x + input_width + space_w,
                input_y + (INPUT_HEIGHT - help_layout.size.y) / 2.0,
            )
        } else {
            (0.0, label_h)
        };
        let help_rect = Rect::from_min_size(
            pos2(
                rect.left() + hx.min(width - help_w).max(0.0),
                rect.top() + hy,
            ),
            vec2(help_w, line_h),
        );
        let help_response = flow
            .ui
            .interact(
                help_rect,
                flow.ui.make_persistent_id(("help", id)),
                Sense::click(),
            )
            .on_hover_cursor(CursorIcon::PointingHand);
        let color = if help_response.is_pointer_button_down_on() {
            colors.active_link
        } else {
            colors.link
        };
        help_layout.paint(
            flow.ui.painter(),
            pos2(
                help_rect.left(),
                help_rect.top() + (line_h - help_layout.size.y) / 2.0,
            ),
            color,
        );
        if help_response.hovered() {
            flow.ui.painter().line_segment(
                [
                    pos2(help_rect.left(), help_rect.bottom() - 1.5),
                    pos2(help_rect.left() + help_w, help_rect.bottom() - 1.5),
                ],
                Stroke::new(1.0, color),
            );
        }
        if rw_theme::a11y::enabled() {
            rw_theme::a11y::link(
                flow.ui.ctx(),
                &format!("{id}.help"),
                help_label,
                href,
                help_rect,
            );
        }
        if help_response.clicked() {
            crate::bridge::open_url(href);
        }
    }
    response.changed()
}

/// Label followed by a 100%-wide, 150px-tall textarea.
pub fn textarea_row(
    flow: &mut Flow<'_>,
    margin_top: f32,
    margin_bottom: f32,
    label: &str,
    value: &mut String,
    id: &str,
    colors: &Colors,
) -> bool {
    let style = colors.normal();
    let label_layout = text::layout(
        flow.ui.ctx(),
        label,
        style,
        Overflow::Wrap(flow.width.max(1.0)),
    );
    let label_h = label_layout.size.y;
    let (rect, _) = flow.alloc(
        margin_top,
        margin_bottom,
        label_h + TEXTAREA_HEIGHT,
        Sense::hover(),
    );
    label_layout.paint(flow.ui.painter(), rect.min, colors.text);
    let area = Rect::from_min_size(
        pos2(rect.left(), rect.top() + label_h),
        vec2(flow.width, TEXTAREA_HEIGHT),
    );
    let field_id = flow.ui.make_persistent_id(("packager.textarea", id));
    let response = draw_box_input(
        flow.ui,
        area,
        colors,
        value,
        "",
        false,
        field_id,
        id,
        label,
        BoxKind::Multiline,
    );
    response.changed()
}

/// Label with a native-looking `<select>`. Returns the select rect and whether it was clicked.
pub fn select_row(
    flow: &mut Flow<'_>,
    margin_top: f32,
    margin_bottom: f32,
    label: &str,
    name: &str,
    options: &[(String, String)],
    selected: &str,
    id: &str,
    colors: &Colors,
) -> (Rect, bool) {
    let style = colors.normal();
    let width = flow.width;
    let select_w = select_width(flow.ui, options);
    let label_layout = if label.is_empty() {
        None
    } else {
        Some(text::layout(
            flow.ui.ctx(),
            label,
            style,
            Overflow::Wrap(width.max(1.0)),
        ))
    };
    let space_w = text::measure_width(flow.ui.ctx(), " ", style);
    let last = label_layout
        .as_ref()
        .and_then(|layout| layout.lines.last())
        .map(|line| (line.width, line.height));
    let same_line = match last {
        Some((w, _)) => w + space_w + select_w <= width,
        None => true,
    };
    let (row_h, select_x, select_y) = match (&label_layout, last) {
        (Some(layout), Some((w, lh))) if same_line => {
            let top = layout.size.y - lh;
            (
                top + lh.max(SELECT_HEIGHT),
                w + space_w,
                top + (lh - SELECT_HEIGHT) / 2.0,
            )
        }
        (Some(layout), _) => (layout.size.y + SELECT_HEIGHT, 0.0, layout.size.y),
        (None, _) => (SELECT_HEIGHT, 0.0, 0.0),
    };
    let (rect, _) = flow.alloc(margin_top, margin_bottom, row_h, Sense::hover());
    if let Some(layout) = &label_layout {
        layout.paint(flow.ui.painter(), rect.min, colors.text);
    }
    let select_rect = Rect::from_min_size(
        pos2(
            (rect.left() + select_x).min(rect.right() - select_w),
            rect.top() + select_y,
        ),
        vec2(select_w, SELECT_HEIGHT),
    );
    let select_id = flow.ui.make_persistent_id(("packager.select", id));
    let hovered = flow.ui.rect_contains_pointer(select_rect);
    let response = flow
        .ui
        .interact(select_rect, select_id, Sense::click())
        .on_hover_cursor(CursorIcon::PointingHand);
    let selected_label = paint_select(
        flow.ui.painter(),
        select_rect,
        options,
        selected,
        colors,
        hovered,
    );
    if rw_theme::a11y::enabled() {
        let full_name = if name.is_empty() {
            selected_label
        } else {
            format!("{name}: {selected_label}")
        };
        rw_theme::a11y::button(flow.ui.ctx(), id, &full_name, select_rect);
    }
    (select_rect, response.clicked())
}

pub fn parse_hex_color(value: &str) -> Option<[u8; 3]> {
    let value = value.trim().trim_start_matches('#');
    if value.len() != 6 {
        return None;
    }
    let r = u8::from_str_radix(&value[0..2], 16).ok()?;
    let g = u8::from_str_radix(&value[2..4], 16).ok()?;
    let b = u8::from_str_radix(&value[4..6], 16).ok()?;
    Some([r, g, b])
}

pub fn hex_color(rgb: [u8; 3]) -> String {
    format!("#{:02x}{:02x}{:02x}", rgb[0], rgb[1], rgb[2])
}

/// Label with an `<input type="color">` swatch first. Returns (swatch rect, clicked).
pub fn color_row(
    flow: &mut Flow<'_>,
    margin_top: f32,
    margin_bottom: f32,
    label: &str,
    hex: &str,
    id: &str,
    colors: &Colors,
) -> (Rect, bool) {
    let style = colors.normal();
    let width = flow.width;
    let label_layout = if label.is_empty() {
        None
    } else {
        Some(text::layout(
            flow.ui.ctx(),
            label,
            style,
            Overflow::Wrap((width - COLOR_INPUT_WIDTH - 6.0).max(1.0)),
        ))
    };
    let space_w = text::measure_width(flow.ui.ctx(), " ", style);
    let label_h = label_layout.as_ref().map_or(0.0, |layout| layout.size.y);
    let row_h = label_h.max(COLOR_INPUT_HEIGHT);
    let (rect, _) = flow.alloc(margin_top, margin_bottom, row_h, Sense::hover());
    let swatch = Rect::from_min_size(
        pos2(rect.left(), rect.top() + (row_h - COLOR_INPUT_HEIGHT) / 2.0),
        vec2(COLOR_INPUT_WIDTH, COLOR_INPUT_HEIGHT),
    );
    let painter = flow.ui.painter();
    // Chromium's color input: 50x27 border box, 1px border, 3px padding around the swatch.
    painter.rect(
        swatch,
        2.0,
        colors.input_bg,
        Stroke::new(
            1.0,
            if colors.dark {
                Color32::from_rgb(0x88, 0x88, 0x88)
            } else {
                Color32::from_rgb(0x76, 0x76, 0x76)
            },
        ),
        StrokeKind::Inside,
    );
    let rgb = parse_hex_color(hex).unwrap_or([0, 0, 0]);
    let inner = swatch.shrink(3.0);
    painter.rect_filled(
        inner,
        CornerRadius::same(1),
        Color32::from_rgb(rgb[0], rgb[1], rgb[2]),
    );
    if let Some(layout) = &label_layout {
        let x = swatch.right() + space_w;
        let y = rect.top() + (row_h - layout.size.y) / 2.0;
        layout.paint(painter, pos2(x.min(rect.right()), y), colors.text);
    }
    let response = flow
        .ui
        .interact(
            swatch,
            flow.ui.make_persistent_id(("packager.color", id)),
            Sense::click(),
        )
        .on_hover_cursor(CursorIcon::PointingHand);
    if rw_theme::a11y::enabled() {
        rw_theme::a11y::button(flow.ui.ctx(), id, &format!("{label}: {hex}"), swatch);
    }
    (swatch, response.clicked())
}

#[derive(Clone, Debug)]
pub struct Token {
    pub text: String,
    pub link: Option<String>,
}

/// Build a localized `ComplexMessage`: text split around `{placeholders}`.
pub fn complex_tokens(
    locale: &str,
    template_key: &str,
    values: &[(&str, String, String)],
) -> Vec<Token> {
    let message = crate::i18n::t(locale, template_key);
    let mut tokens = Vec::new();
    let mut rest = message.as_str();
    loop {
        let Some(open) = rest.find('{') else {
            if !rest.is_empty() {
                tokens.push(Token {
                    text: rest.to_owned(),
                    link: None,
                });
            }
            break;
        };
        if open > 0 {
            tokens.push(Token {
                text: rest[..open].to_owned(),
                link: None,
            });
        }
        let tail = &rest[open + 1..];
        let Some(close) = tail.find('}') else {
            tokens.push(Token {
                text: rest[open..].to_owned(),
                link: None,
            });
            break;
        };
        let name = &tail[..close];
        if let Some((_, text, href)) = values.iter().find(|(key, _, _)| *key == name) {
            tokens.push(Token {
                text: text.clone(),
                link: Some(href.clone()),
            });
        } else {
            tokens.push(Token {
                text: format!("{{{name}}}"),
                link: None,
            });
        }
        rest = &tail[close + 1..];
    }
    tokens
}

struct Piece {
    text: String,
    link: Option<String>,
    width: f32,
    is_space: bool,
}

/// Whether a line may break between `before` and `next`: next to a Chinese or Japanese character,
/// but not before closing punctuation or after an opening bracket.
fn breaks_between(before: &str, next: char) -> bool {
    let wide = |ch: char| matches!(ch, '\u{2E80}'..='\u{A4CF}' | '\u{F900}'..='\u{FAFF}' | '\u{FF00}'..='\u{FFEF}');
    let Some(last) = before.chars().last() else {
        return false;
    };
    (wide(last) || wide(next))
        && !"、。，．・：；？！）」』】〕》〉ーぁぃぅぇぉっゃゅょァィゥェォッャュョ,.;:!?)]}"
            .contains(next)
        && !"（「『【〔《〈([{".contains(last)
}

/// A `<p>` containing mixed text and links. Returns a clicked URL.
#[allow(clippy::too_many_arguments)]
pub fn rich_paragraph(
    flow: &mut Flow<'_>,
    margin_top: f32,
    margin_bottom: f32,
    tokens: &[Token],
    text_color: Color32,
    link_color: Color32,
    a11y_prefix: &str,
    colors: &Colors,
) -> Option<String> {
    let style = colors.normal();
    let width = flow.width;
    // Runs of different scripts have different line boxes; they share the lowest baseline.
    let (mut line_h, mut baseline) = (0.0_f32, 0.0_f32);
    for token in tokens {
        let layout = text::layout(flow.ui.ctx(), &token.text, style, Overflow::Visible);
        line_h = line_h.max(layout.size.y);
        baseline = baseline.max(layout.baseline);
    }
    let mut pieces = Vec::new();
    for token in tokens {
        let mut current = String::new();
        let mut current_space = None;
        for ch in token.text.chars() {
            let is_space = ch.is_whitespace();
            if let Some(previous) = current_space
                && (previous != is_space || (!is_space && breaks_between(&current, ch)))
            {
                let width = text::measure_width(flow.ui.ctx(), &current, style);
                pieces.push(Piece {
                    text: std::mem::take(&mut current),
                    link: token.link.clone(),
                    width,
                    is_space: previous,
                });
            }
            current_space = Some(is_space);
            current.push(ch);
        }
        if !current.is_empty() {
            let width = text::measure_width(flow.ui.ctx(), &current, style);
            pieces.push(Piece {
                text: current,
                link: token.link.clone(),
                width,
                is_space: current_space.unwrap_or(false),
            });
        }
    }
    let mut placed: Vec<(String, Option<String>, f32, f32, f32)> = Vec::new();
    let mut x = 0.0;
    let mut y = 0.0;
    for piece in pieces {
        if piece.is_space {
            if x > 0.0 && x + piece.width <= width {
                if piece.link.is_some() {
                    placed.push((piece.text, piece.link, x, y, piece.width));
                }
                x += piece.width;
            }
            continue;
        }
        if x > 0.0 && x + piece.width > width {
            y += line_h;
            x = 0.0;
        }
        if piece.width > width {
            for ch in piece.text.chars() {
                let ch_width = text::measure_width(flow.ui.ctx(), &ch.to_string(), style);
                if x > 0.0 && x + ch_width > width {
                    y += line_h;
                    x = 0.0;
                }
                placed.push((ch.to_string(), piece.link.clone(), x, y, ch_width));
                x += ch_width;
            }
            continue;
        }
        placed.push((piece.text, piece.link.clone(), x, y, piece.width));
        x += piece.width;
    }
    let lines = ((y / line_h).floor() as usize) + 1;
    let (rect, _) = flow.alloc(
        margin_top,
        margin_bottom,
        lines as f32 * line_h,
        Sense::hover(),
    );
    let ctx = flow.ui.ctx().clone();
    let painter = flow.ui.painter();
    let mut link_rects: HashMap<String, Rect> = HashMap::new();
    for (text, link, px, py, w) in &placed {
        let top = rect.top() + *py;
        let color = if link.is_some() {
            link_color
        } else {
            text_color
        };
        let layout = text::layout(&ctx, text, style, Overflow::Visible);
        let run_top = top + baseline - layout.baseline;
        layout.paint(painter, pos2(rect.left() + *px, run_top), color);
        if let Some(href) = link {
            // Underline, including the inter-word space inside a multi-word link.
            let underline_y = top + line_h - 1.5;
            painter.line_segment(
                [
                    pos2(rect.left() + *px, underline_y),
                    pos2(rect.left() + *px + *w, underline_y),
                ],
                Stroke::new(1.0, color),
            );
            let piece_rect = Rect::from_min_size(pos2(rect.left() + *px, top), vec2(*w, line_h));
            link_rects
                .entry(href.clone())
                .and_modify(|existing| *existing = existing.union(piece_rect))
                .or_insert(piece_rect);
        }
    }
    let mut clicked = None;
    let mut seen = Vec::<String>::new();
    for token in tokens {
        let Some(href) = &token.link else {
            continue;
        };
        if seen.contains(href) {
            continue;
        }
        seen.push(href.clone());
        let Some(link_rect) = link_rects.get(href).copied() else {
            continue;
        };
        let index = seen.len() - 1;
        let name = tokens
            .iter()
            .filter(|other| other.link.as_deref() == Some(href.as_str()))
            .map(|other| other.text.as_str())
            .collect::<String>();
        let response = flow
            .ui
            .interact(
                link_rect,
                flow.ui.make_persistent_id((a11y_prefix, "link", index)),
                Sense::click(),
            )
            .on_hover_cursor(CursorIcon::PointingHand);
        if rw_theme::a11y::enabled() {
            rw_theme::a11y::link(
                flow.ui.ctx(),
                &format!("{a11y_prefix}.link.{index}"),
                &name,
                href,
                link_rect,
            );
        }
        if response.clicked() {
            clicked = Some(href.clone());
        }
    }
    clicked
}

/// Checkbox/radio row. `radio_group = Some(group)` draws a radio; `None` a checkbox.
#[allow(clippy::too_many_arguments)]
pub fn choice_row(
    flow: &mut Flow<'_>,
    margin_top: f32,
    margin_bottom: f32,
    id: &str,
    name: &str,
    label: &str,
    checked: bool,
    radio_group: Option<&str>,
    help: Option<(&str, &str)>,
    colors: &Colors,
) -> bool {
    let style = colors.normal();
    let width = flow.width;
    let help_style = style;
    // LearnMore.svelte renders "(?)" and keeps the localized label as its title / ARIA name.
    let help_layout =
        help.map(|(_, _)| text::layout(flow.ui.ctx(), "(?)", help_style, Overflow::Visible));
    let help_w = help_layout.as_ref().map_or(0.0, |layout| layout.size.x);
    let line_h = text::measure(flow.ui.ctx(), "Mg", style).y;
    let space_w = text::measure_width(flow.ui.ctx(), " ", style);
    let text_x = 22.0;
    let text_w = (width - text_x).max(1.0);
    let label_layout = text::layout(flow.ui.ctx(), label, style, Overflow::Wrap(text_w));
    let label_h = label_layout.size.y;
    let last_line = label_layout
        .lines
        .last()
        .map(|line| (line.width, line.height));
    let help_same_line = match (&help_layout, last_line) {
        (Some(_), Some((w, _))) => w + space_w + help_w <= text_w,
        _ => false,
    };
    let row_h = if help_layout.is_some() && !help_same_line {
        label_h + line_h
    } else {
        label_h.max(18.0)
    };
    let (rect, _) = flow.alloc(margin_top, margin_bottom, row_h.max(20.0), Sense::hover());
    let hovered = flow.ui.rect_contains_pointer(rect);
    {
        let painter = flow.ui.painter();
        let control_rect = Rect::from_min_size(
            pos2(
                rect.left() + 4.0,
                rect.top()
                    + ((label_layout
                        .lines
                        .first()
                        .map_or(line_h, |line| line.height)
                        .min(row_h)
                        - 13.0)
                        / 2.0),
            ),
            vec2(13.0, 13.0),
        );
        match radio_group {
            Some(_) => draw_radio(painter, control_rect, checked, colors, hovered),
            None => draw_checkbox(painter, control_rect, checked, colors, hovered),
        }
        label_layout.paint(painter, pos2(rect.left() + text_x, rect.top()), colors.text);
    }
    // Clickable row: the label block toggles, like the native `<label class="option">`.
    let main_rect =
        Rect::from_min_max(rect.min, pos2(rect.right(), rect.top() + label_h.max(20.0)));
    let main_response = flow
        .ui
        .interact(
            main_rect,
            flow.ui.make_persistent_id((id, "row")),
            Sense::click(),
        )
        .on_hover_cursor(CursorIcon::PointingHand);
    if rw_theme::a11y::enabled() {
        if let Some(group) = radio_group {
            rw_theme::a11y::radio(flow.ui.ctx(), id, name, group, main_rect, checked, false);
        } else {
            rw_theme::a11y::checkbox(flow.ui.ctx(), id, name, main_rect, checked);
        }
    }
    let mut help_clicked = false;
    if let (Some((href, help_label)), Some(help_layout)) = (help, &help_layout) {
        let (hx, hy) = if help_same_line {
            let last = last_line.unwrap_or((0.0, line_h));
            let top = label_layout.size.y - last.1;
            (
                text_x + last.0 + space_w,
                top + (last.1 - help_layout.size.y) / 2.0,
            )
        } else {
            (text_x, label_h + (line_h - help_layout.size.y) / 2.0)
        };
        let area = Rect::from_min_size(
            pos2(rect.left() + hx, rect.top() + hy),
            vec2(help_layout.size.x, help_layout.size.y.max(line_h)),
        );
        // Added after the row interaction so the anchor sits above the label for the pointer.
        let response = flow
            .ui
            .interact(
                area,
                flow.ui.make_persistent_id((id, "help")),
                Sense::click(),
            )
            .on_hover_cursor(CursorIcon::PointingHand);
        let color = if response.is_pointer_button_down_on() {
            colors.active_link
        } else {
            colors.link
        };
        help_layout.paint(
            flow.ui.painter(),
            pos2(
                area.left(),
                area.top() + (area.height() - help_layout.size.y) / 2.0,
            ),
            color,
        );
        if response.hovered() {
            flow.ui.painter().line_segment(
                [
                    pos2(area.left(), area.bottom() - 1.0),
                    pos2(area.left() + help_layout.size.x, area.bottom() - 1.0),
                ],
                Stroke::new(1.0, color),
            );
        }
        if rw_theme::a11y::enabled() {
            rw_theme::a11y::link(flow.ui.ctx(), &format!("{id}.help"), help_label, href, area);
        }
        if response.clicked() {
            help_clicked = true;
            crate::bridge::open_url(href);
        }
    }
    if help_clicked {
        false
    } else {
        main_response.clicked()
    }
}

/// One flex row from SelectProject: radio + label, vertically centred in `min_height`.
#[allow(clippy::too_many_arguments)]
pub fn radio_line(
    flow: &mut Flow<'_>,
    margin_top: f32,
    margin_bottom: f32,
    min_height: f32,
    id: &str,
    name: &str,
    label: &str,
    checked: bool,
    group: &str,
    colors: &Colors,
) -> bool {
    let style = colors.normal();
    let line_h = text::measure(flow.ui.ctx(), "Mg", style).y;
    let row_h = min_height.max(line_h).max(13.0);
    let (rect, _) = flow.alloc(margin_top, margin_bottom, row_h, Sense::hover());
    let control = Rect::from_min_size(
        pos2(rect.left() + 4.0, rect.center().y - 6.5),
        vec2(13.0, 13.0),
    );
    let hovered = flow.ui.rect_contains_pointer(rect);
    draw_radio(flow.ui.painter(), control, checked, colors, hovered);
    let label_layout = text::layout(flow.ui.ctx(), label, style, Overflow::Visible);
    label_layout.paint(
        flow.ui.painter(),
        pos2(
            rect.left() + 22.0,
            rect.center().y - label_layout.size.y / 2.0,
        ),
        colors.text,
    );
    let response = flow
        .ui
        .interact(
            rect,
            flow.ui.make_persistent_id(("radio-line", id)),
            Sense::click(),
        )
        .on_hover_cursor(CursorIcon::PointingHand);
    if rw_theme::a11y::enabled() {
        rw_theme::a11y::radio(flow.ui.ctx(), id, name, group, rect, checked, false);
    }
    response.clicked()
}

/// A bulleted `<ul>` with the browser's default indent.
pub fn bullet_list(
    flow: &mut Flow<'_>,
    margin_top: f32,
    margin_bottom: f32,
    items: &[String],
    colors: &Colors,
) -> Rect {
    let style = colors.normal();
    let line_h = text::measure(flow.ui.ctx(), "Mg", style).y;
    let text_width = (flow.width - 40.0).max(1.0);
    let layouts: Vec<text::TextLayout> = items
        .iter()
        .map(|item| text::layout(flow.ui.ctx(), item, style, Overflow::Wrap(text_width)))
        .collect();
    let height = layouts.iter().map(|layout| layout.size.y).sum::<f32>();
    let (rect, _) = flow.alloc(margin_top, margin_bottom, height, Sense::hover());
    let mut y = rect.top();
    for layout in &layouts {
        let painter = flow.ui.painter();
        let bullet_layout = text::layout(flow.ui.ctx(), "•", style, Overflow::Visible);
        bullet_layout.paint(painter, pos2(rect.left() + 24.0, y), colors.text);
        layout.paint(painter, pos2(rect.left() + 40.0, y), colors.text);
        y += layout.size.y;
        let _ = line_h;
    }
    rect
}

/// Yellow `.warning` box around one bold paragraph.
pub fn warning_box(flow: &mut Flow<'_>, text: &str, margin_top: f32, margin_bottom: f32) -> Rect {
    let style = TextStyle::gui(16.0).bold();
    let inner_width = (flow.width - 20.0).max(1.0);
    let layout = text::layout(flow.ui.ctx(), text, style, Overflow::Wrap(inner_width));
    let height = layout.size.y + 20.0;
    let (rect, _) = flow.alloc(margin_top, margin_bottom, height, Sense::hover());
    let painter = flow.ui.painter();
    // PackagerOptions.svelte:308-314 (yellow, black, 10px padding, radius 10px, bold).
    painter.rect_filled(rect, 10.0, Color32::YELLOW);
    layout.paint(
        painter,
        pos2(rect.left() + 10.0, rect.top() + 10.0),
        Color32::BLACK,
    );
    rect
}

/// The application-settings warning: intro, four bullets, outro, all inside one yellow box.
pub fn warning_with_list(
    flow: &mut Flow<'_>,
    margin_top: f32,
    margin_bottom: f32,
    intro: &str,
    items: &[String],
    outro: &str,
) -> Rect {
    let style = TextStyle::gui(16.0).bold();
    let inner_width = (flow.width - 20.0).max(1.0);
    let intro_layout = text::layout(flow.ui.ctx(), intro, style, Overflow::Wrap(inner_width));
    let list_width = (inner_width - 40.0).max(1.0);
    let item_layouts: Vec<text::TextLayout> = items
        .iter()
        .map(|item| text::layout(flow.ui.ctx(), item, style, Overflow::Wrap(list_width)))
        .collect();
    let outro_layout = text::layout(flow.ui.ctx(), outro, style, Overflow::Wrap(inner_width));
    let list_h: f32 = item_layouts.iter().map(|layout| layout.size.y).sum();
    let list_margin = 16.0;
    let total_h = 10.0
        + intro_layout.size.y
        + list_margin
        + list_h
        + list_margin
        + outro_layout.size.y
        + 10.0;
    let (rect, _) = flow.alloc(margin_top, margin_bottom, total_h, Sense::hover());
    let painter = flow.ui.painter();
    painter.rect_filled(rect, 10.0, Color32::YELLOW);
    let mut y = rect.top() + 10.0;
    intro_layout.paint(painter, pos2(rect.left() + 10.0, y), Color32::BLACK);
    y += intro_layout.size.y + list_margin;
    for layout in &item_layouts {
        let bullet = text::layout(flow.ui.ctx(), "•", style, Overflow::Visible);
        bullet.paint(painter, pos2(rect.left() + 30.0, y), Color32::BLACK);
        layout.paint(painter, pos2(rect.left() + 50.0, y), Color32::BLACK);
        y += layout.size.y;
    }
    y += list_margin;
    outro_layout.paint(painter, pos2(rect.left() + 10.0, y), Color32::BLACK);
    rect
}

/// A centred inline row of links separated by plain `" - "` runs. Returns the clicked URL.
pub fn centered_link_row(
    flow: &mut Flow<'_>,
    margin_top: f32,
    margin_bottom: f32,
    items: &[(String, String)],
    colors: &Colors,
    a11y_prefix: &str,
) -> Option<String> {
    let style = colors.normal();
    let sep = " - ";
    let sep_w = text::measure_width(flow.ui.ctx(), sep, style);
    let widths: Vec<f32> = items
        .iter()
        .map(|(label, _)| text::measure_width(flow.ui.ctx(), label, style))
        .collect();
    let total = widths.iter().sum::<f32>() + sep_w * items.len().saturating_sub(1) as f32;
    let line_h = text::measure(flow.ui.ctx(), "Mg", style).y;
    let (rect, _) = flow.alloc(margin_top, margin_bottom, line_h, Sense::hover());
    let start_x = rect.left() + ((flow.width - total) / 2.0).max(0.0);
    let painter = flow.ui.painter();
    let mut x = start_x;
    let mut clicked = None;
    for (index, (label, href)) in items.iter().enumerate() {
        let w = widths[index];
        let link_rect = Rect::from_min_size(pos2(x, rect.top()), vec2(w, line_h));
        let response = flow
            .ui
            .interact(
                link_rect,
                flow.ui.make_persistent_id((a11y_prefix, "link", index)),
                Sense::click(),
            )
            .on_hover_cursor(CursorIcon::PointingHand);
        let color = if response.is_pointer_button_down_on() {
            colors.active_link
        } else {
            colors.link
        };
        text::paint(painter, pos2(x, rect.top()), label, style, color);
        painter.line_segment(
            [
                pos2(x, rect.bottom() - 1.5),
                pos2(x + w, rect.bottom() - 1.5),
            ],
            Stroke::new(1.0, color),
        );
        if rw_theme::a11y::enabled() {
            rw_theme::a11y::link(
                flow.ui.ctx(),
                &format!("{a11y_prefix}.{index}"),
                label,
                href,
                link_rect,
            );
        }
        if response.clicked() {
            clicked = Some(href.clone());
        }
        x += w;
        if index + 1 < items.len() {
            text::paint(painter, pos2(x, rect.top()), sep, style, colors.text);
            x += sep_w;
        }
    }
    clicked
}

/// A single centred link on its own line (footer documentation).
pub fn centered_link(
    flow: &mut Flow<'_>,
    margin_top: f32,
    margin_bottom: f32,
    label: &str,
    href: &str,
    colors: &Colors,
    a11y_id: &str,
) -> bool {
    let style = colors.normal();
    let w = text::measure_width(flow.ui.ctx(), label, style);
    let line_h = text::measure(flow.ui.ctx(), "Mg", style).y;
    let (rect, _) = flow.alloc(margin_top, margin_bottom, line_h, Sense::hover());
    let link_rect = Rect::from_min_size(
        pos2(rect.left() + ((flow.width - w) / 2.0).max(0.0), rect.top()),
        vec2(w, line_h),
    );
    let response = flow
        .ui
        .interact(
            link_rect,
            flow.ui.make_persistent_id(("footer-link", a11y_id)),
            Sense::click(),
        )
        .on_hover_cursor(CursorIcon::PointingHand);
    let color = if response.is_pointer_button_down_on() {
        colors.active_link
    } else {
        colors.link
    };
    text::paint(flow.ui.painter(), link_rect.min, label, style, color);
    flow.ui.painter().line_segment(
        [
            pos2(link_rect.left(), link_rect.bottom() - 1.5),
            pos2(link_rect.right(), link_rect.bottom() - 1.5),
        ],
        Stroke::new(1.0, color),
    );
    if rw_theme::a11y::enabled() {
        rw_theme::a11y::link(flow.ui.ctx(), a11y_id, label, href, link_rect);
    }
    response.clicked()
}

/// Centred standalone select (theme, locale).
pub fn centered_select(
    flow: &mut Flow<'_>,
    margin_top: f32,
    margin_bottom: f32,
    options: &[(String, String)],
    selected: &str,
    id: &str,
    colors: &Colors,
) -> (Rect, bool) {
    let w = select_width(flow.ui, options);
    let (rect, _) = flow.alloc(margin_top, margin_bottom, SELECT_HEIGHT, Sense::hover());
    let select_rect = Rect::from_min_size(
        pos2(rect.left() + ((flow.width - w) / 2.0).max(0.0), rect.top()),
        vec2(w, SELECT_HEIGHT),
    );
    let hovered = flow.ui.rect_contains_pointer(select_rect);
    let response = flow
        .ui
        .interact(
            select_rect,
            flow.ui.make_persistent_id(("footer-select", id)),
            Sense::click(),
        )
        .on_hover_cursor(CursorIcon::PointingHand);
    let selected_label = paint_select(
        flow.ui.painter(),
        select_rect,
        options,
        selected,
        colors,
        hovered,
    );
    if rw_theme::a11y::enabled() {
        rw_theme::a11y::button(flow.ui.ctx(), id, &selected_label, select_rect);
    }
    (select_rect, response.clicked())
}
