// Stage shaders for FastWarp Native Player:
// - Instanced pen lines: ported from scratch-render sprite.vert/sprite.frag & engine/web/render/index.js (MPL-2.0)
// - Instanced sprites and stamps with all 7 Scratch graphic effects: reused from crates/rw-stage-render/src/shaders/sprite.wgsl (GPL-3.0-only, ported from LLK/TurboWarp scratch-render)

const EFFECT_COLOR: u32      = 1u << 0u;
const EFFECT_FISHEYE: u32    = 1u << 1u;
const EFFECT_WHIRL: u32      = 1u << 2u;
const EFFECT_PIXELATE: u32   = 1u << 3u;
const EFFECT_MOSAIC: u32     = 1u << 4u;
const EFFECT_BRIGHTNESS: u32 = 1u << 5u;
const EFFECT_GHOST: u32      = 1u << 6u;

const EPSILON: f32 = 1e-3;
const K_CENTER: vec2<f32> = vec2<f32>(0.5, 0.5);
const SQRT_2: f32 = 1.4142135623730951;

struct StageUniforms {
    // xy = stage size (or pen pixel size for lines), z = pen quality scale, w = unused
    size_and_quality: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u_stage: StageUniforms;
@group(1) @binding(0) var u_skin: texture_2d<f32>;
@group(1) @binding(1) var u_sampler: sampler;

// -----------------------------------------------------------------------------
// Instanced pen lines (10 floats directly from rt.wasm's command buffer)
// -----------------------------------------------------------------------------

struct LineInstance {
    @location(0) line_color: vec4<f32>,
    @location(1) thickness_and_length: vec2<f32>,
    @location(2) pen_points: vec4<f32>,
};

struct LineVertexOutput {
    @builtin(position) clip_position: vec4<f32>,
    @location(0) tex_coord: vec2<f32>,
    @location(1) @interpolate(flat) line_color: vec4<f32>,
    @location(2) @interpolate(flat) line_thickness: f32,
    @location(3) @interpolate(flat) line_length: f32,
};

@vertex
fn vs_line(@builtin(vertex_index) vi: u32, in: LineInstance) -> LineVertexOutput {
    var out: LineVertexOutput;
    let q = u_stage.size_and_quality.z;
    let tl = in.thickness_and_length * q;
    let pts = in.pen_points * q;
    let a_pos = vec2<f32>(f32(vi & 1u), f32((vi >> 1u) & 1u));

    let expanded_radius = (tl.x * 0.5) + SQRT_2;
    let tx = mix(0.0, tl.y + (expanded_radius * 2.0), a_pos.x) - expanded_radius;
    let ty = ((a_pos.y - 0.5) * expanded_radius) + 0.5;
    out.tex_coord = vec2<f32>(tx, ty);

    var pos = vec2<f32>(
        a_pos.x * (tl.y + 2.0 * expanded_radius) - expanded_radius,
        a_pos.y * (2.0 * expanded_radius) - expanded_radius,
    );

    var point_diff = pts.zw;
    if (abs(point_diff.x) < EPSILON && abs(point_diff.y) < EPSILON) {
        point_diff.x = EPSILON;
    }
    let normalized = point_diff / max(tl.y, EPSILON);
    pos = mat2x2<f32>(normalized.x, normalized.y, -normalized.y, normalized.x) * pos;
    pos = pos + pts.xy;

    // Pen points store (x0, -y0, dx, -dy) so pos.y runs down from center; wgpu NDC +Y is top.
    let ndc = vec2<f32>(
        pos.x * (2.0 / u_stage.size_and_quality.x),
        -pos.y * (2.0 / u_stage.size_and_quality.y),
    );
    out.clip_position = vec4<f32>(ndc, 0.0, 1.0);
    out.line_color = clamp(in.line_color, vec4<f32>(0.0), vec4<f32>(1.0));
    out.line_thickness = tl.x;
    out.line_length = tl.y;
    return out;
}

@fragment
fn fs_line(in: LineVertexOutput) -> @location(0) vec4<f32> {
    let d = ((in.tex_coord.x - clamp(in.tex_coord.x, 0.0, in.line_length)) * 0.5) + 0.5;
    var line = distance(vec2<f32>(0.5, 0.5), vec2<f32>(d, in.tex_coord.y)) * 2.0;
    line = line - ((in.line_thickness - 1.0) * 0.5);
    if (line >= 1.0) {
        discard;
    }
    return in.line_color * clamp(1.0 - line, 0.0, 1.0);
}

// -----------------------------------------------------------------------------
// Branchless RGB <-> HSV conversions (crates/rw-stage-render/src/shaders/sprite.wgsl)
// -----------------------------------------------------------------------------

fn convert_rgb_to_hsv(rgb: vec3<f32>) -> vec3<f32> {
    let hue_offsets = vec4<f32>(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
    let temp1 = select(
        vec4<f32>(rgb.gb, hue_offsets.xy),
        vec4<f32>(rgb.bg, hue_offsets.wz),
        rgb.b > rgb.g,
    );
    let temp2 = select(
        vec4<f32>(temp1.xyw, rgb.r),
        vec4<f32>(rgb.r, temp1.yzx),
        rgb.r > temp1.x,
    );
    let m = min(temp2.y, temp2.w);
    let chroma = temp2.x - m;
    let value = temp2.x;
    return vec3<f32>(
        abs(temp2.z + (temp2.w - temp2.y) / (6.0 * chroma + EPSILON)),
        chroma / (temp2.x + EPSILON),
        value,
    );
}

fn convert_hue_to_rgb(hue: f32) -> vec3<f32> {
    let r = abs(hue * 6.0 - 3.0) - 1.0;
    let g = 2.0 - abs(hue * 6.0 - 2.0);
    let b = 2.0 - abs(hue * 6.0 - 4.0);
    return clamp(vec3<f32>(r, g, b), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn convert_hsv_to_rgb(hsv: vec3<f32>) -> vec3<f32> {
    let rgb = convert_hue_to_rgb(hsv.x);
    let c = hsv.z * hsv.y;
    return rgb * c + vec3<f32>(hsv.z - c);
}

// -----------------------------------------------------------------------------
// Instanced sprites and stamps with the 7 Scratch graphic effects
// -----------------------------------------------------------------------------

struct SpriteInstance {
    // m0, m1, m4, m5 of Drawable's 2D affine model matrix
    @location(0) m0145: vec4<f32>,
    // m12, m13, skin_width, skin_height
    @location(1) m12_13_skin: vec4<f32>,
    // color, fisheye, whirl, pixelate
    @location(2) fx_a: vec4<f32>,
    // mosaic, brightness, ghost
    @location(3) fx_b: vec3<f32>,
    @location(4) effect_bits: u32,
};

struct SpriteVertexOutput {
    @builtin(position) clip_position: vec4<f32>,
    @location(0) tex_coord: vec2<f32>,
    @location(1) @interpolate(flat) skin_size: vec2<f32>,
    @location(2) @interpolate(flat) fx_a: vec4<f32>,
    @location(3) @interpolate(flat) fx_b: vec3<f32>,
    @location(4) @interpolate(flat) effect_bits: u32,
};

@vertex
fn vs_sprite(@builtin(vertex_index) vi: u32, in: SpriteInstance) -> SpriteVertexOutput {
    var out: SpriteVertexOutput;
    let uv = vec2<f32>(f32(vi & 1u), f32((vi >> 1u) & 1u));
    // Matches render_cpu::Affine::stage(u, v) and scratch-render's quad geometry.
    let px = 0.5 - uv.x;
    let py = uv.y - 0.5;
    let stage_pos = vec2<f32>(
        in.m0145.x * px + in.m0145.z * py + in.m12_13_skin.x,
        in.m0145.y * px + in.m0145.w * py + in.m12_13_skin.y,
    );
    let ndc = stage_pos * (2.0 / u_stage.size_and_quality.xy);
    out.clip_position = vec4<f32>(ndc, 0.0, 1.0);
    out.tex_coord = uv;
    out.skin_size = in.m12_13_skin.zw;
    out.fx_a = in.fx_a;
    out.fx_b = in.fx_b;
    out.effect_bits = in.effect_bits;
    return out;
}

@fragment
fn fs_sprite(in: SpriteVertexOutput) -> @location(0) vec4<f32> {
    let effect_bits = in.effect_bits;
    var texcoord0 = in.tex_coord;

    // 1. Mosaic
    if ((effect_bits & EFFECT_MOSAIC) != 0u) {
        texcoord0 = fract(in.fx_b.x * texcoord0);
    }

    // 2. Pixelate
    if ((effect_bits & EFFECT_PIXELATE) != 0u) {
        let u_pixelate = in.fx_a.w;
        if (u_pixelate > 0.0) {
            let pixel_texel_size = in.skin_size / u_pixelate;
            texcoord0 = (floor(texcoord0 * pixel_texel_size) + K_CENTER) / pixel_texel_size;
        }
    }

    // 3. Whirl
    if ((effect_bits & EFFECT_WHIRL) != 0u) {
        let k_radius: f32 = 0.5;
        let offset = texcoord0 - K_CENTER;
        let offset_magnitude = length(offset);
        let whirl_factor = max(1.0 - (offset_magnitude / k_radius), 0.0);
        let whirl_actual = in.fx_a.z * whirl_factor * whirl_factor;
        let sin_whirl = sin(whirl_actual);
        let cos_whirl = cos(whirl_actual);
        let rotation_matrix = mat2x2<f32>(
            cos_whirl, -sin_whirl,
            sin_whirl, cos_whirl,
        );
        texcoord0 = rotation_matrix * offset + K_CENTER;
    }

    // 4. Fisheye
    if ((effect_bits & EFFECT_FISHEYE) != 0u) {
        let v = (texcoord0 - K_CENTER) / K_CENTER;
        let vec_length = length(v);
        let r = pow(min(vec_length, 1.0), in.fx_a.y) * max(1.0, vec_length);
        let unit = select(vec2<f32>(0.0, 0.0), v / vec_length, vec_length > 0.0);
        texcoord0 = K_CENTER + r * unit * K_CENTER;
    }

    var frag_color = textureSample(u_skin, u_sampler, texcoord0);

    // 5. Color & 6. Brightness
    let enable_color = (effect_bits & EFFECT_COLOR) != 0u;
    let enable_brightness = (effect_bits & EFFECT_BRIGHTNESS) != 0u;
    if (enable_color || enable_brightness) {
        var rgb = clamp(frag_color.rgb / (frag_color.a + EPSILON), vec3<f32>(0.0), vec3<f32>(1.0));

        if (enable_color) {
            var hsv = convert_rgb_to_hsv(rgb);
            let min_lightness: f32 = 0.11 / 2.0;
            let min_saturation: f32 = 0.09;
            if (hsv.z < min_lightness) {
                hsv = vec3<f32>(0.0, 1.0, min_lightness);
            } else if (hsv.y < min_saturation) {
                hsv = vec3<f32>(0.0, min_saturation, hsv.z);
            }
            var hue = hsv.x + in.fx_a.x;
            hue = hue - floor(hue);
            if (hue < 0.0) {
                hue = hue + 1.0;
            }
            hsv.x = hue;
            rgb = convert_hsv_to_rgb(hsv);
        }

        if (enable_brightness) {
            rgb = clamp(rgb + vec3<f32>(in.fx_b.y), vec3<f32>(0.0), vec3<f32>(1.0));
        }

        frag_color = vec4<f32>(rgb * (frag_color.a + EPSILON), frag_color.a);
    }

    // 7. Ghost
    if ((effect_bits & EFFECT_GHOST) != 0u) {
        frag_color = frag_color * in.fx_b.z;
    }

    return frag_color;
}
