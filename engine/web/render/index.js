// MPL-2.0. WebGL renderer behaviour ported from TurboWarp scratch-render.
import {Batch, PEN, UNITS as TEXTURE_SLOTS} from './batch.js';
import {tightBounds} from './hull.js';
import {ortho, Affine, computeDrawableAffine, moveDrawableAffine, aabbFromAffine, Bounds} from './math.js';
import {convertEffects, transformColor, transformPoint} from './effects.js';
import {CostumeStore} from './costumes.js';
import {resetDocumentFonts} from './fonts.js';
import {BubbleStore} from './bubbles.js';
import {Silhouette} from './silhouette.js';
import {newPlane, outlinesMeet, planeCovers, planesMeet, straighten} from './planes.js';
import {createProgram, spriteSources, uniformLocations, createTexture} from './gl.js';
import {sparseCover, SPARSE_CELLS, SPARSE_LOOK} from './cover.js';
import {texelBits, pickTexel} from './texel-bits.js';

const COLOR_EFFECTS = 33; // color, brightness
const FLOATS_PER_LINE = 8;
const FLOATS_PER_DOT = 7;
const LINE_BYTES = FLOATS_PER_LINE * 4;
const MOST_LINES = 200000; // sent to the GPU at once
const DIRECT_LINE_LIMIT = 100000; // most lines drawn straight to the canvas in one frame
const DIRECT_LINE_STREAK = 3; // repeated clear-and-redraw frames before direct pen starts
const DIRECT_ACCUMULATE_STREAK = 3;
const DIRECT_ACCUMULATE_MAX_LINES = 2048;
const DIRECT_ACCUMULATE_COST = 400000;
const DIRECT_MIXED_STREAK = 3;
const DIRECT_MIXED_MAX_BATCHES = 8;
const DIRECT_MIXED_MAX_BYTES = 1024 * 1024;
const GATHER_BYTES = 32 + (1024 * 12), GATHERED = 8; // as in rt.blood; the words before the list
const INSTANCE_STRIDE = 32;
const STAMPS_AT_ONCE = 4096;
const BG = [1, 1, 1, 1];

// WebGL2 pen line shader: matches reference-shaders.js math exactly, scales by u_penQuality on GPU
// (eliminating the JS HQ-pen scaling loop), drops dead v_penPoints varying, and discards 0-coverage
// corner fragments to save ROP blend bandwidth on thick lines. The precision is part of the result: mediump is
// 16 bits on some GPUs, and TurboWarp's lines are drawn with it.
const LINE_VERT = `#version 300 es
precision mediump float;
uniform vec2 u_stageSize;
uniform highp float u_penQuality;
uniform float u_flipY;
layout(location = 0) in vec2 a_position;
layout(location = 1) in highp vec4 a_lineColor;
layout(location = 2) in vec2 a_lineThicknessAndLength;
layout(location = 3) in highp vec4 a_penPoints;
layout(location = 4) in highp float a_lineAlpha;
flat out vec4 v_lineColor;
out float v_lineThickness;
out float v_lineLength;
out vec2 v_texCoord;
const float epsilon = 1e-3;
void main() {
    vec2 tl = a_lineThicknessAndLength * u_penQuality;
    vec4 pts = a_penPoints * vec4(u_penQuality, -u_penQuality, u_penQuality, -u_penQuality);
    vec2 position = a_position;
    float expandedRadius = (tl.x * 0.5) + 1.4142135623730951;
    v_texCoord.x = mix(0.0, tl.y + (expandedRadius * 2.0), a_position.x) - expandedRadius;
    v_texCoord.y = ((a_position.y - 0.5) * expandedRadius) + 0.5;
    position.x *= tl.y + (2.0 * expandedRadius);
    position.y *= 2.0 * expandedRadius;
    position -= expandedRadius;
    vec2 pointDiff = pts.zw;
    pointDiff.x = (abs(pointDiff.x) < epsilon && abs(pointDiff.y) < epsilon) ? epsilon : pointDiff.x;
    vec2 normalized = pointDiff / max(tl.y, epsilon);
    position = mat2(normalized.x, normalized.y, -normalized.y, normalized.x) * position;
    position += pts.xy;
    position *= 2.0 / u_stageSize;
    gl_Position = a_lineAlpha == 0.0 ? vec4(2.0, 2.0, 2.0, 1.0) : vec4(position.x, position.y * u_flipY, 0.0, 1.0);
    // a_lineColor.a holds the ink correction byte (ttw src/rt.rs ink_fix), normalized to [0,1].
    highp ivec3 fix = (ivec3(a_lineColor.a * 255.0 + 0.5) / ivec3(1, 6, 36)) % 6;
    highp vec3 c = a_lineColor.rgb * a_lineAlpha;
    v_lineColor = vec4(intBitsToFloat(floatBitsToInt(c) + fix - ivec3(greaterThan(fix, ivec3(2))) * 6), a_lineAlpha);
    v_lineThickness = tl.x;
    v_lineLength = tl.y;
}`;
const LINE_FRAG = `#version 300 es
precision mediump float;
flat in vec4 v_lineColor;
in float v_lineThickness;
in float v_lineLength;
in vec2 v_texCoord;
out vec4 color;
void main() {
    float d = ((v_texCoord.x - clamp(v_texCoord.x, 0.0, v_lineLength)) * 0.5) + 0.5;
    float line = distance(vec2(0.5), vec2(d, v_texCoord.y)) * 2.0;
    line -= ((v_lineThickness - 1.0) * 0.5);
    if (line >= 1.0) discard;
    color = v_lineColor * clamp(1.0 - line, 0.0, 1.0);
}`;

const LINE_BLOCK_VERT = LINE_VERT
    .replace('uniform vec2 u_stageSize;', 'uniform highp vec2 u_stageSize;')
    .replace('out float v_lineThickness;', 'flat out float v_lineThickness;')
    .replace('out float v_lineLength;', 'flat out float v_lineLength;')
    .replace('out vec2 v_texCoord;', 'out vec2 v_texCoord; flat out highp vec4 v_lineAt;')
    .replace('    v_lineThickness = tl.x;', '    v_lineAt = vec4(pts.xy, normalized);\n    v_lineThickness = tl.x;');
const LINE_BLOCK_FRAG = `#version 300 es
precision highp float;
flat in mediump vec4 v_lineColor;
flat in mediump float v_lineThickness;
flat in mediump float v_lineLength;
flat in highp vec4 v_lineAt;
uniform highp vec2 u_stageSize;
uniform highp float u_zoom;
out vec4 color;
void main() {
    vec2 p = (floor(gl_FragCoord.xy / u_zoom) + 0.5 - u_stageSize * 0.5) * vec2(1.0, -1.0) - v_lineAt.xy;
    vec2 q = vec2(dot(v_lineAt.zw, p), dot(vec2(-v_lineAt.w, v_lineAt.z), p));
    float cover = clamp((v_lineThickness + 1.0) * 0.5 - length(vec2(q.x - clamp(q.x, 0.0, v_lineLength), q.y)), 0.0, 1.0);
    if (cover <= 0.0) discard;
    color = v_lineColor * cover;
}`;

// Fullscreen triangle & occlusion-query helpers (zero CPU readback stall):
// DIFF_FRAG detects whether a repeated non-clearing pen draw changed any pixel.
// CLEAR_FRAG detects whether a texture has any non-opaque pixel (for fullscreen cover culling).
const FULL_VERT = `#version 300 es
void main() { gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0, 0.0, 1.0); }`;
const DIFF_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_a;
uniform sampler2D u_b;
out vec4 color;
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    if (texelFetch(u_a, p, 0) == texelFetch(u_b, p, 0)) discard;
    color = vec4(1.0);
}`;
const CLEAR_FRAG = `#version 300 es
precision highp float;
uniform sampler2D u_tex;
uniform ivec2 u_origin;
out vec4 color;
void main() {
    if (texelFetch(u_tex, ivec2(gl_FragCoord.xy) + u_origin, 0).a == 1.0) discard;
    color = vec4(1.0);
}`;


// One output pixel for each cell of a sparse picture. Every sample sits on a texel corner with linear
// filtering, so stepping by two texels looks at all of them; the extra texel around the cell keeps
// interpolation in the real draw from reaching ink that the grid would otherwise miss.
const SPARSE_COVER_FRAG = `#version 300 es
precision highp float;
uniform highp sampler2D u_tex;
uniform ivec2 u_origin;
uniform ivec2 u_size;
uniform int u_x0;
out vec4 color;
void main() {
    ivec2 cell = ivec2(gl_FragCoord.xy) - ivec2(u_x0, 0);
    ivec2 size = u_size, texSize = textureSize(u_tex, 0);
    ivec2 a = max(cell * size / ${SPARSE_CELLS} - 1, 0);
    ivec2 b = min(((cell + 1) * size + ${SPARSE_CELLS - 1}) / ${SPARSE_CELLS} + 1, size);
    color = vec4(0.0);
    for (int y = a.y; y < b.y; y += 2) {
        for (int x = a.x; x < b.x; x += 2) {
            vec2 at = vec2(u_origin + ivec2(x + 1, y + 1)) / vec2(texSize);
            if (textureLod(u_tex, at, 0.0).a > 0.0) {
                color = vec4(1.0);
                return;
            }
        }
    }
}`;

const INSTANCED_VERT = `#version 300 es
precision highp float;
uniform vec4 u_place;
in vec2 a_texCoord;
in vec4 a_modelA;
in vec2 a_modelB;
in vec4 a_uvRect;
in vec4 a_fx0;
in vec4 a_fx1;
in vec2 a_skinSize;
in vec4 a_texture;
in vec4 a_part;
in vec4 a_limit;
out highp vec2 v_texCoord;
flat out highp vec4 v_uvRect;
flat out vec4 v_fx1;
flat out highp vec4 v_texture;
flat out highp vec4 v_limit;
flat out vec4 v_fx0;
flat out vec2 v_skinSize;
void main() {
    // Only the part of the costume that shows. Texture x runs against stage x.
    // Not mix(): at 1 it need not give exactly the second value, and pieces side by side must share their corners.
    vec2 at = vec2(a_texCoord.x < 0.5 ? a_part.x : a_part.z, a_texCoord.y < 0.5 ? a_part.y : a_part.w);
    vec2 corner = vec2(0.5 - at.x, at.y - 0.5);
    vec2 world = a_modelA.xy * corner.x + a_modelA.zw * corner.y + a_modelB;
    gl_Position = vec4(world * u_place.xy + u_place.zw, 1.0 - a_texture.z / 8192.0, 1.0); // later is nearer
    v_texCoord = at;
    v_uvRect = a_uvRect;
    v_fx1 = a_fx1;
    v_texture = a_texture;
    v_limit = a_limit;
    v_fx0 = a_fx0;
    v_skinSize = a_skinSize;
}`;

// Marks where opaque parts will be, so that nothing is painted below them.
const SOLID_VERT = `#version 300 es
precision highp float;
uniform vec4 u_place;
in vec2 a_texCoord;
in vec4 a_modelA;
in vec4 a_modelB; // offset, order
in vec4 a_part;
void main() {
    vec2 at = vec2(a_texCoord.x < 0.5 ? a_part.x : a_part.z, a_texCoord.y < 0.5 ? a_part.y : a_part.w);
    vec2 world = a_modelA.xy * (0.5 - at.x) + a_modelA.zw * (at.y - 0.5) + a_modelB.xy;
    gl_Position = vec4(world * u_place.xy + u_place.zw, 1.0 - a_modelB.z / 8192.0, 1.0);
}`;
const SOLID_FRAG = `#version 300 es
precision mediump float;
out vec4 color;
void main() { color = vec4(0.0); }`;
const SOLID_STRIDE = 12;
// Units 0..13 are sticky batch texture slots; units 14..15 are reserved for uploads, diff queries, and quads.
const SPARE_A = 14;
const SPARE_B = 15;
// Every heavy effect is compiled in only where it is used; BRIGHTNESS is always included behind a
// warp-uniform flat mask check so plain and brightness instances never split batches.
const INSTANCED_FRAG = `#version 300 es
precision mediump float;
#ifdef SINGLE
uniform sampler2D u_skin;
#else
uniform sampler2D u_skins[${TEXTURE_SLOTS}];
#endif
uniform highp float u_texelScale; // how finely this GPU reads a coordinate; see texel-bits.js
uniform highp int u_texelShift;
in highp vec2 v_texCoord;
flat in highp vec4 v_uvRect;
flat in highp vec4 v_limit; // the texels of this costume: left, top, right, bottom
flat in highp vec4 v_texture; // slot, tint green, order, texels across the page if one texel is taken as it is
flat in vec4 v_fx1; // mosaic, brightness, ghost, mask
flat in vec4 v_fx0; // color, fisheye, whirl, pixelate
flat in vec2 v_skinSize;
out vec4 color;
const float epsilon = 1e-3;
#ifdef COLOR
vec3 convertRGB2HSV(vec3 rgb) {
    const vec4 hueOffsets = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
    vec4 temp1 = rgb.b > rgb.g ? vec4(rgb.bg, hueOffsets.wz) : vec4(rgb.gb, hueOffsets.xy);
    vec4 temp2 = rgb.r > temp1.x ? vec4(rgb.r, temp1.yzx) : vec4(temp1.xyw, rgb.r);
    float m = min(temp2.y, temp2.w);
    float C = temp2.x - m;
    float V = temp2.x;
    return vec3(abs(temp2.z + (temp2.w - temp2.y) / (6.0 * C + epsilon)), C / (temp2.x + epsilon), V);
}
vec3 convertHue2RGB(float hue) {
    float r = abs(hue * 6.0 - 3.0) - 1.0;
    float g = 2.0 - abs(hue * 6.0 - 2.0);
    float b = 2.0 - abs(hue * 6.0 - 4.0);
    return clamp(vec3(r, g, b), 0.0, 1.0);
}
vec3 convertHSV2RGB(vec3 hsv) {
    vec3 rgb = convertHue2RGB(hsv.x);
    float c = hsv.z * hsv.y;
    return rgb * c + hsv.z - c;
}
#endif
const highp vec2 kCenter = vec2(0.5, 0.5);
vec4 skin(highp vec2 uv) {
#ifdef SINGLE
    return textureLod(u_skin, uv, 0.0);
#else
    switch (int(v_texture.x)) {
${Array.from({length: TEXTURE_SLOTS - 1}, (_, i) => `    case ${i}: return textureLod(u_skins[${i}], uv, 0.0);`).join('\n')}
    default: return textureLod(u_skins[${TEXTURE_SLOTS - 1}], uv, 0.0);
    }
#endif
}
void main() {
    int mask = int(v_fx1.w);
    highp vec2 at = v_texCoord;
#ifdef MOSAIC
    if ((mask & 16) != 0) {
        highp float mos = v_fx1.x;
        at = fract(mos * at);
    }
#endif
#ifdef PIXELATE
    if ((mask & 8) != 0) {
        highp vec2 sz = v_skinSize;
        highp float px = v_fx0.w;
        highp vec2 pixelTexelSize = sz / px;
        at = (floor(at * pixelTexelSize) + kCenter) / pixelTexelSize;
    }
#endif
#ifdef WHIRL
    if ((mask & 4) != 0) {
        const highp float kRadius = 0.5;
        highp vec2 offset = at - kCenter;
        highp float whirlFactor = max(1.0 - (length(offset) / kRadius), 0.0);
        highp float wf = v_fx0.z;
        highp float whirlActual = wf * whirlFactor * whirlFactor;
        highp float sinWhirl = sin(whirlActual);
        highp float cosWhirl = cos(whirlActual);
        at = mat2(cosWhirl, -sinWhirl, sinWhirl, cosWhirl) * offset + kCenter;
    }
#endif
#ifdef FISHEYE
    if ((mask & 2) != 0) {
        highp vec2 vec = (at - kCenter) / kCenter;
        highp float vecLength = length(vec);
        highp float fe = v_fx0.y;
        highp float r = pow(min(vecLength, 1.0), fe) * max(1.0, vecLength);
        at = kCenter + r * (vec / vecLength) * kCenter;
    }
#endif
    // Not worked out per corner: which texel a pixel on the border between two takes hangs on the last bit.
    highp vec2 uv = at * v_uvRect.zw;
    // Between the texels of this picture alone, as if it had a texture to itself like in TurboWarp.
    if (v_texture.w > 0.0) {
        highp uvec2 size = uvec2(v_uvRect.zw * v_texture.w + 0.5);
        PICK_TEXEL
        uv = (vec2(texel) + 0.5) / v_texture.w;
    }
    uv = clamp(v_uvRect.xy + uv, v_limit.xy, v_limit.zw);
    color = skin(uv);
    if (color.a == 0.0) discard;
    if ((mask & 256) != 0) color.rgb = vec3(v_fx0.x, v_texture.y, v_fx1.y) * color.a;
#if defined(COLOR)
    if ((mask & 1) != 0) {
        color.rgb = clamp(color.rgb / (color.a + epsilon), 0.0, 1.0);
        vec3 hsv = convertRGB2HSV(color.xyz);
        const float minLightness = 0.11 / 2.0;
        const float minSaturation = 0.09;
        if (hsv.z < minLightness) hsv = vec3(0.0, 1.0, minLightness);
        else if (hsv.y < minSaturation) hsv = vec3(0.0, minSaturation, hsv.z);
        hsv.x = mod(hsv.x + v_fx0.x, 1.0);
        if (hsv.x < 0.0) hsv.x += 1.0;
        color.rgb = convertHSV2RGB(hsv);
        if ((mask & 32) != 0) color.rgb = clamp(color.rgb + vec3(v_fx1.y), vec3(0), vec3(1));
        color.rgb *= color.a + epsilon;
    } else
#endif
    if ((mask & 32) != 0) {
        float a = color.a + epsilon;
        color.rgb = clamp(color.rgb + vec3(v_fx1.y * a), vec3(0.0), vec3(a));
    }
    color *= v_fx1.z;
}`;
// Words of a target that decide its picture: x, y, direction, size, effects, costume, visible,
// rotation style, costume base and count.

// Draws that begin at this picture or later share one description of the instance buffer.
const SHARED_PLACE = 256;
const MOVING_EFFECTS = 6; // fisheye, whirl
const SCATTERING_EFFECTS = 24; // pixelate, mosaic: any part can show anywhere
const FEATURES = ['COLOR', 'FISHEYE', 'WHIRL', 'PIXELATE', 'MOSAIC', 'SINGLE']; // effectMask bits 0..4, plus SINGLE
const ALL_FEATURES = 31;
const SINGLE = 32; // every picture of the draw comes from the same texture
const maskMatches = (a, b) => (
    a[3] > 0 &&
    (a[0] & 0b11111100) === (b[0] & 0b11111100) &&
    (a[1] & 0b11111100) === (b[1] & 0b11111100) &&
    (a[2] & 0b11111100) === (b[2] & 0b11111100)
);
const packColor = color => ((color[0] & 255) << 16) | ((color[1] & 255) << 8) | (color[2] & 255);
const unpackColor = packed => [(packed >>> 16) & 255, (packed >>> 8) & 255, packed & 255];
const LOOK_BYTES = 112, LOOK_COLORS = 64, PLACE_BYTES = 280, MOST_PLACES = 64; // as in rt.blood
const planeA = newPlane(), planeB = newPlane();

class Renderer {
    constructor (canvas, {width = 480, height = 360, hq = false} = {}) {
        this.canvas = canvas;
        const gl = canvas.getContext('webgl2', {
            alpha: false,
            depth: true,
            antialias: false,
            powerPreference: 'default'
        });
        if (!gl) throw new Error('WebGL2 is not available');
        this.gl = gl;
        this.stageWidth = width;
        this.stageHeight = height;
        this.hq = !!hq;
        this.costumes = new CostumeStore(gl);
        this.costumes.onSpare = () => this._activeTexture(SPARE_B);
        this.bubbles = new BubbleStore(gl);
        this.projection = ortho(-width / 2, width / 2, -height / 2, height / 2, -1, 1);
        this.drawStats = {drawCalls: 0, stamps: 0, lines: 0, totalDrawCalls: 0, totalStamps: 0, totalLines: 0};
        this._affine = new Affine();
        this._bounds = new Bounds();
        this._queryStates = new Map();
        this._position = [0, 0];
        this.penReads = 0;
        this._penColumns = [];
        this._scene = {layers: [], same: false, target: 0, costumes: null, outlines: 0, penReads: 0, hq: false, age: 0, ages: new Uint32Array(0), colors: new Uint32Array(0), across: 0, middleX: 0, middleY: 0};
        this._queryBox = new Bounds();
        this._ahead = {at: 0, target: 0};
        this._color = new Uint8ClampedArray(4);
        this._blend = new Uint8ClampedArray(4);
        this._local = [0, 0];
        this.fences = [];
        this._batch = null; // from bindRuntime to the next project
        this.unitFilter = new Array(TEXTURE_SLOTS).fill(null);
        this._spareSampler = null;
        this.pointedAt = -1;
        // Set when something other than the project changed the picture: a new size, bubble or image.
        this.stale = true;
        // The video sensing preview layer, created only by projects that use the extension.
        this.video = null;
        this._quadModel = new Float32Array(16);
        this._quadUniforms = new Map();
        this._programs = new Map();
        // Last WebGL state set through the helpers below, to skip repeated calls.
        this._glProgram = null;
        this._glFramebuffer = null;
        this._glVAO = null;
        this._glViewportW = -1;
        this._glViewportH = -1;
        this._glActiveTexture = 0;
        this._clearR = NaN; this._clearG = NaN; this._clearB = NaN; this._clearA = NaN;
        this._lineAttribOffset = -1;
        this._gather = 0;
        this._placeX = 0;
        this._placeY = 0;
        this._placeOx = 0;
        this._placeOy = 0;
        this._solidPx = NaN;
        this._solidPy = NaN;
        this._solidOx = NaN;
        this._solidOy = NaN;
        this._cmdAddr = -1;
        this._penPackPtr = 0;
        this._penPackCap = 0;
        this._penSettled = false;
        this._penDeferred = null;
        this._penDirectStreak = 0;
        this._penOverlayDeferred = null;
        this._penOverlayStreak = 0;
        this._penMixedDeferred = null;
        this._penMixedStreak = 0;
        this.penWaiting = false;
        this._calm = null;
        this._clearQuery = null;
        this._coverAsks = [];
        this._coverLook = null;
        this._coverGPUOff = false;
        // A context can already be lost when the renderer is made (a project loaded while it is
        // gone): nothing is built then, and the first restore builds everything.
        this._lost = !!(gl.isContextLost && gl.isContextLost());
        this._disposed = false;
        // What the project being drawn needs: set by setNeeds while it loads.
        this.effectsUsed = false;
        this.penUsed = false;
        this.lineProgram = this.lineUniforms = this.lineBlockProgram = this.lineBlockUniforms = null;
        this.lineVAO = this.linePositionBuffer = this.lineDataBuffer = null;
        // Without preventDefault the browser never restores the context.
        this._onContextLost = event => {
            if (event && typeof event.preventDefault === 'function') event.preventDefault();
            this._contextLost();
        };
        this._onContextRestored = () => this._contextRestored();
        if (this._lost) {
            canvas.width = width;
            canvas.height = height;
            this.penQuality = 1;
            this.penWidth = Math.max(1, Math.round(width));
            this.penHeight = Math.max(1, Math.round(height));
            this.penTexture = this.penFramebuffer = this.penDepth = null;
            this.penSilhouette = new Silhouette();
            this.penPixels = new Uint8ClampedArray(this.penWidth * this.penHeight * 4);
            this.penSilDirty = this.penEmpty = true;
            this.penLost = true;
            this._forgetSeen();
            this.instancePrograms = [];
            this.instanceVAOs = [];
            this.texelBits = 0;
            this._askTexelBits = null;
            this.parallelCompile = null;
            this.costumes.lost = true;
            this.stale = true;
        } else {
            this._initGL();
            canvas.width = width;
            canvas.height = height;
            this.penQuality = 1;
            this._createPenLayer(width, height);
            this._setHQ(hq, true);
        }
        if (typeof canvas.addEventListener === 'function') {
            canvas.addEventListener('webglcontextlost', this._onContextLost);
            canvas.addEventListener('webglcontextrestored', this._onContextRestored);
        }
    }

    _initGL () {
        const gl = this.gl;
        this._depthAttachment = [gl.DEPTH_ATTACHMENT];
        this._askTexelBits = texelBits(gl);
        gl.disable(gl.DEPTH_TEST);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        // Shared quad geometry, exactly matching scratch-render's position/texture-coordinate pairs.
        const quad = new Float32Array([
            -0.5, -0.5, 1, 0,
            0.5, -0.5, 0, 0,
            -0.5, 0.5, 1, 1,
            -0.5, 0.5, 1, 1,
            0.5, -0.5, 0, 0,
            0.5, 0.5, 0, 1
        ]);
        this.quadBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);

        this.spriteVAO = gl.createVertexArray();
        gl.bindVertexArray(this.spriteVAO);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);

        this.instanceBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, 1024 * INSTANCE_STRIDE * 4, gl.DYNAMIC_DRAW);
        // By the first picture of a draw; see _instancesFrom.
        this.instanceVAOs = [];
        gl.bindVertexArray(null);

        this.solidProgram = createProgram(gl, SOLID_VERT, SOLID_FRAG, {a_texCoord: 1, a_modelA: 2, a_modelB: 3, a_part: 4});
        this.solidPlaceLoc = gl.getUniformLocation(this.solidProgram, 'u_place');
        this.solidVAO = gl.createVertexArray();
        gl.bindVertexArray(this.solidVAO);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
        this.solidBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.solidBuffer);
        for (let i = 0; i < 3; i++) {
            gl.enableVertexAttribArray(2 + i);
            gl.vertexAttribPointer(2 + i, 4, gl.FLOAT, false, SOLID_STRIDE * 4, i * 16);
            gl.vertexAttribDivisor(2 + i, 1);
        }

        // Pen line geometry and attributes, only for projects that draw with the pen.
        if (this.penUsed) this._initLine();

        this._emptyVAO = gl.createVertexArray();

        [this.nearestSampler, this.linearSampler] = [gl.NEAREST, gl.LINEAR].map(filter => {
            const sampler = gl.createSampler();
            for (const name of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.samplerParameteri(sampler, name, filter);
            for (const name of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.samplerParameteri(sampler, name, gl.CLAMP_TO_EDGE);
            return sampler;
        });
        // Complete 1x1 fallback texture so every sticky unit 0..13 always holds a readable texture.
        this._activeTexture(SPARE_B);
        this._dummyTex = createTexture(gl, 1, 1, gl.NEAREST);
        for (let u = 0; u < TEXTURE_SLOTS; u++) {
            this._activeTexture(u);
            gl.bindTexture(gl.TEXTURE_2D, this._dummyTex);
            gl.bindSampler(u, this.nearestSampler);
            this.unitFilter[u] = this.nearestSampler;
        }
        this._activeTexture(SPARE_B);
        // All flat outputs come from per-instance attributes. Let ANGLE keep the
        // original vertex order on backends that take flat values from vertex zero.
        const provoking = gl.getExtension('WEBGL_provoking_vertex');
        if (provoking) provoking.provokingVertexWEBGL(provoking.FIRST_VERTEX_CONVENTION_WEBGL);
        this.parallelCompile = gl.getExtension('KHR_parallel_shader_compile');
        this.instancePrograms = new Array(SINGLE * 2).fill(null);
        const first = [0, SINGLE];
        if (this.effectsUsed) first.push(ALL_FEATURES);
        const started = first.map(features => [features, this._startProgram(features)]);
        this.texelBits = this._askTexelBits().bits;
        this._askTexelBits = null;
        for (const [features, program] of started) this._finishProgram(features, program);
        this._initQueries();
    }

    // What the occlusion queries share: whether anything passed is the whole answer, so the memory
    // behind it is never read. One largest-size target fits every costume variant and the pen layer,
    // which means it can be made and validated here instead of inside a frame. A pixel is drawn
    // through both programs as well, so the driver builds their pipelines before the first frame.
    _initQueries () {
        const gl = this.gl;
        const size = Math.min(2048, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
        const fb = gl.createFramebuffer(), rb = gl.createRenderbuffer();
        gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.R8, size, size);
        this._bindFramebuffer(fb);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);
        const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        this._querySize = complete ? size : 0;
        this._queryFB = fb;
        this._queryRB = rb;
        const clearProgram = createProgram(gl, FULL_VERT, CLEAR_FRAG);
        this._useProgram(clearProgram);
        gl.uniform1i(gl.getUniformLocation(clearProgram, 'u_tex'), 15);
        this._clearQuery = {program: clearProgram, originLoc: gl.getUniformLocation(clearProgram, 'u_origin')};
        this._diffProgram = createProgram(gl, FULL_VERT, DIFF_FRAG);
        this._useProgram(this._diffProgram);
        gl.uniform1i(gl.getUniformLocation(this._diffProgram, 'u_a'), 14);
        gl.uniform1i(gl.getUniformLocation(this._diffProgram, 'u_b'), 15);
        if (complete) {
            this._setViewport(1, 1);
            this._bindVertexArray(this._emptyVAO);
            this._activeTexture(SPARE_A);
            gl.bindTexture(gl.TEXTURE_2D, this._dummyTex);
            this._activeTexture(SPARE_B);
            gl.bindTexture(gl.TEXTURE_2D, this._dummyTex);
            this._useProgram(clearProgram);
            gl.uniform2i(this._clearQuery.originLoc, 0, 0);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            this._useProgram(this._diffProgram);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            gl.flush();
        }
        this._bindFramebuffer(null);
    }

    // Drivers build a program's pipeline at its first real draw, inside whatever frame that is.
    // Draw one instance of nothing with each of them here instead: a zeroed instance lands every
    // vertex on the same point, so nothing is rasterized, but the pipeline is there before the
    // first frame. Sprites are drawn to the canvas and stamped into the pen layer, so both of
    // those targets see a draw.
    _warmPrograms () {
        if (this._lost || !this.penFramebuffer) return;
        const gl = this.gl;
        const entries = [];
        for (const entry of this.instancePrograms) if (entry && entry.ready) entries.push(entry);
        if (!entries.length) return;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array(INSTANCE_STRIDE));
        this._instancesFrom(0);
        for (const fb of [null, this.penFramebuffer]) {
            this._bindFramebuffer(fb);
            for (const entry of entries) {
                this._useProgram(entry.program);
                gl.uniform4f(entry.placeLoc, this._placeX, this._placeY, this._placeOx, this._placeOy);
                entry.px = this._placeX; entry.py = this._placeY; entry.ox = this._placeOx; entry.oy = this._placeOy;
                gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, 1);
            }
            this._drawQuad(this._dummyTex, 1, 1, 0, 0, 0, 0, 0, 0);
        }
        // Lines are only ever drawn into the pen layer, and its pixel format is not the canvas's:
        // this draw has to happen there or the pipeline the lines use is never built.
        if (this.lineProgram && this.lineVAO) {
            this._bindFramebuffer(this.penFramebuffer);
            this._useProgram(this.lineProgram);
            gl.uniform2f(this.lineUniforms.u_stageSize, this.penWidth, this.penHeight);
            gl.uniform1f(this.lineUniforms.u_penQuality, this.penQuality);
            gl.uniform1f(this.lineUniforms.u_flipY, 1);
            this._bindVertexArray(this.lineVAO);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
        }
        this._bindFramebuffer(null);
        gl.flush();
    }

    // The pen's line program and buffers. Made while a project with the pen loads, or when a line
    // is drawn without having been told.
    _initLine () {
        const gl = this.gl;
        if (!this.lineProgram) {
            this.lineProgram = createProgram(gl, LINE_VERT, LINE_FRAG);
            this.lineUniforms = uniformLocations(gl, this.lineProgram, ['u_stageSize', 'u_penQuality', 'u_flipY']);
        }
        if (this.lineVAO) return;
        this.lineVAO = gl.createVertexArray();
        this._bindVertexArray(this.lineVAO);
        this.linePositionBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.linePositionBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([1, 0, 0, 0, 1, 1, 0, 1]), gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
        this.lineDataBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.lineDataBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(FLOATS_PER_LINE), gl.STREAM_DRAW);
        this._lineAttribOffset = -1;
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, LINE_BYTES, 24);
        gl.vertexAttribDivisor(1, 1);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 2, gl.FLOAT, false, LINE_BYTES, 16);
        gl.vertexAttribDivisor(2, 1);
        gl.enableVertexAttribArray(3);
        gl.vertexAttribPointer(3, 4, gl.FLOAT, false, LINE_BYTES, 0);
        gl.vertexAttribDivisor(3, 1);
        gl.enableVertexAttribArray(4);
        gl.vertexAttribPointer(4, 1, gl.FLOAT, false, LINE_BYTES, 28);
        gl.vertexAttribDivisor(4, 1);
    }

    _initLineBlock () {
        if (this.lineBlockProgram) return;
        const gl = this.gl;
        this.lineBlockProgram = createProgram(gl, LINE_BLOCK_VERT, LINE_BLOCK_FRAG);
        this.lineBlockUniforms = uniformLocations(gl, this.lineBlockProgram, ['u_stageSize', 'u_penQuality', 'u_flipY', 'u_zoom']);
    }

    _dropLine () {
        const gl = this.gl;
        if (this.lineProgram) { gl.deleteProgram(this.lineProgram); this.lineProgram = null; this.lineUniforms = null; }
        if (this.lineBlockProgram) { gl.deleteProgram(this.lineBlockProgram); this.lineBlockProgram = null; this.lineBlockUniforms = null; }
        if (this.lineVAO) { gl.deleteVertexArray(this.lineVAO); this.lineVAO = null; }
        if (this.linePositionBuffer) { gl.deleteBuffer(this.linePositionBuffer); this.linePositionBuffer = null; }
        if (this.lineDataBuffer) { gl.deleteBuffer(this.lineDataBuffer); this.lineDataBuffer = null; }
    }

    // What the project's blocks need, told while it loads: without graphic effects it never uses the
    // program with all of them, without the pen it never draws a pen line. Made before the start, so
    // the first frame waits no longer than before. A mix of effects that turns up anyway still
    // compiles the fallback program in _programFor, and a line still makes the line program.
    setNeeds ({effects = false, pen = false} = {}) {
        if (this._disposed) return;
        if (effects && !this.effectsUsed) {
            this.effectsUsed = true;
            if (!this._lost) {
                const entry = this.instancePrograms[ALL_FEATURES];
                if (!entry || !entry.ready) this._finishProgram(ALL_FEATURES, this._startProgram(ALL_FEATURES));
            }
        }
        if (pen && !this.penUsed) {
            this.penUsed = true;
            if (!this._lost) this._initLine();
        }
        this._warmPrograms();
    }

    // A replaced project starts over: shaders only it needed are dropped (setNeeds makes them again).
    _dropProjectPrograms () {
        const entry = this.instancePrograms && this.instancePrograms[ALL_FEATURES];
        if (entry && entry.program && !this._lost) this.gl.deleteProgram(entry.program);
        if (this.instancePrograms) this.instancePrograms[ALL_FEATURES] = null;
        if (this.lineProgram || this.lineBlockProgram || this.lineVAO) {
            if (this._lost) {
                this.lineProgram = this.lineUniforms = this.lineBlockProgram = this.lineBlockUniforms = null;
                this.lineVAO = this.linePositionBuffer = this.lineDataBuffer = null;
            } else {
                this._dropLine();
            }
        }
        this.effectsUsed = false;
        this.penUsed = false;
    }

    // A unit whose texture is about to be deleted, or drawn into, holds the 1x1 one.
    _clearUnit (unit) {
        if (this._lost) return;
        this._activeTexture(unit);
        this.gl.bindTexture(this.gl.TEXTURE_2D, this._dummyTex);
    }

    // Puts a texture on a unit, as the batch asks for it.
    _bindUnit (unit, texture, linear) {
        const {gl} = this, sampler = linear ? this.linearSampler : this.nearestSampler;
        this._activeTexture(unit);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        if (this.unitFilter[unit] === sampler) return;
        gl.bindSampler(unit, sampler);
        this.unitFilter[unit] = sampler;
    }

    _unbindPen () { if (this._batch) this._batch.unbind(PEN); }

    _resetUnits () {
        if (this._lost) return;
        const gl = this.gl;
        for (let u = 0; u < TEXTURE_SLOTS; u++) {
            this._clearUnit(u);
            if (this.unitFilter[u] === this.nearestSampler) continue;
            gl.bindSampler(u, this.nearestSampler);
            this.unitFilter[u] = this.nearestSampler;
        }
        this._spareSampler = null;
    }

    // Binds a texture outside of the batches, for an upload or a draw of its own. Returns its unit.
    _bindSpare (texture, sampler = null) {
        const gl = this.gl;
        this._activeTexture(SPARE_B);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        if (sampler && this._spareSampler !== sampler) {
            gl.bindSampler(SPARE_B, sampler);
            this._spareSampler = sampler;
        }
        return SPARE_B;
    }

    // WebGL state is repeated every frame; a compare is cheaper than the call.
    _useProgram (program) {
        if (this._glProgram !== program) {
            this.gl.useProgram(program);
            this._glProgram = program;
        }
    }

    _bindFramebuffer (framebuffer) {
        if (this._glFramebuffer !== framebuffer) {
            this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, framebuffer);
            this._glFramebuffer = framebuffer;
        }
    }

    _setViewport (width, height) {
        if (this._glViewportW !== width || this._glViewportH !== height) {
            this.gl.viewport(0, 0, width, height);
            this._glViewportW = width;
            this._glViewportH = height;
        }
    }

    _setClearColor (r, g, b, a) {
        if (this._clearR !== r || this._clearG !== g || this._clearB !== b || this._clearA !== a) {
            this.gl.clearColor(r, g, b, a);
            this._clearR = r; this._clearG = g; this._clearB = b; this._clearA = a;
        }
    }

    _bindVertexArray (vao) {
        if (this._glVAO !== vao) {
            this.gl.bindVertexArray(vao);
            this._glVAO = vao;
        }
    }

    _activeTexture (unit) {
        if (this._glActiveTexture !== unit) {
            this.gl.activeTexture(this.gl.TEXTURE0 + unit);
            this._glActiveTexture = unit;
        }
    }

    // Describing where a draw's first picture lies takes 30 calls, more than all the rest of a small draw.
    // Scenes break at the same few places picture after picture, so each place is described once.
    _instancesFrom (first) {
        const at = Math.min(first, SHARED_PLACE), {gl} = this;
        let vao = this.instanceVAOs[at];
        const fresh = !vao;
        if (fresh) vao = this.instanceVAOs[at] = gl.createVertexArray();
        this._bindVertexArray(vao);
        if (fresh) {
            gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
            gl.enableVertexAttribArray(1);
            gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
        }
        if (at === SHARED_PLACE ? this.pointedAt !== first : fresh) {
            gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
            this._pointInstances(first);
            if (at === SHARED_PLACE) this.pointedAt = first;
        }
    }

    // Where the draw's first picture lies in the instance buffer.
    _pointInstances (first) {
        const gl = this.gl, stride = INSTANCE_STRIDE * 4, start = first * stride;
        const attr = (location, size, offset) => {
            gl.enableVertexAttribArray(location);
            gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, start + (offset * 4));
            gl.vertexAttribDivisor(location, 1);
        };
        attr(2, 4, 0);  // model m0,m1,m4,m5
        attr(3, 2, 4);  // model m12,m13
        attr(4, 4, 6);  // uv origin+size
        attr(5, 4, 10); // color fisheye whirl pixelate
        attr(6, 4, 14); // mosaic brightness ghost, effect bits, 256: one color
        attr(7, 2, 18); // logical skin width/height
        attr(8, 4, 20); // texture slot, tint green, order, texels across the page
        attr(9, 4, 24); // part of the costume to draw
        attr(10, 4, 28); // edges of the costume in the texture
    }

    _startProgram (features) {
        const gl = this.gl, program = gl.createProgram();
        const defines = FEATURES.filter((_, i) => features & (1 << i)).map(name => `#define ${name}\n`).join('');
        for (const [type, source] of [[gl.VERTEX_SHADER, INSTANCED_VERT], [gl.FRAGMENT_SHADER, INSTANCED_FRAG]]) {
            const shader = gl.createShader(type);
            gl.shaderSource(shader, source.replace('es\n', `es\n${defines}`).replace('PICK_TEXEL', pickTexel('u_texelScale', 'u_texelShift')));
            gl.compileShader(shader);
            gl.attachShader(program, shader);
            gl.deleteShader(shader);
        }
        ['a_texCoord', 'a_modelA', 'a_modelB', 'a_uvRect', 'a_fx0', 'a_fx1', 'a_skinSize', 'a_texture', 'a_part', 'a_limit']
            .forEach((name, i) => gl.bindAttribLocation(program, i + 1, name));
        gl.linkProgram(program);
        return program;
    }

    _finishProgram (features, program) {
        const gl = this.gl;
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            throw new Error(`WebGL program link failed: ${gl.getProgramInfoLog(program)} ${gl.getAttachedShaders(program).map(x => gl.getShaderInfoLog(x)).join(' ')}`);
        }
        const previous = this.instancePrograms[features];
        if (previous && previous.program && previous.program !== program) gl.deleteProgram(previous.program);
        this._useProgram(program);
        gl.uniform1f(gl.getUniformLocation(program, 'u_texelScale'), 2 ** this.texelBits);
        gl.uniform1i(gl.getUniformLocation(program, 'u_texelShift'), this.texelBits - 8);
        const isSingle = (features & SINGLE) !== 0;
        let skinLoc = null;
        if (isSingle) {
            skinLoc = gl.getUniformLocation(program, 'u_skin');
        } else {
            gl.uniform1iv(gl.getUniformLocation(program, 'u_skins'), Array.from({length: TEXTURE_SLOTS}, (_, i) => i));
        }
        this.instancePrograms[features] = {
            program,
            ready: true,
            placeLoc: gl.getUniformLocation(program, 'u_place'),
            skinLoc,
            skinUnit: -1,
            px: NaN, py: NaN, ox: NaN, oy: NaN
        };
        if (this._batch) this._batch.programReady(features);
    }

    // The set of effects to draw with: the exact one once the browser has compiled it in the
    // background, and everything until then, so that a new effect never stops the movie.
    _programFor (features, otherwise = ALL_FEATURES) {
        const entry = this.instancePrograms[features];
        if (entry && entry.ready) return features;
        if (!this.parallelCompile) {
            if (!this.instancePrograms[otherwise] || !this.instancePrograms[otherwise].ready) {
                this._finishProgram(otherwise, this._startProgram(otherwise));
            }
            return otherwise;
        }
        if (!entry) this.instancePrograms[features] = {program: this._startProgram(features), ready: false};
        else if (entry.asked !== this.costumes.time) {
            entry.asked = this.costumes.time;
            if (this.gl.getProgramParameter(entry.program, this.parallelCompile.COMPLETION_STATUS_KHR)) {
                this._finishProgram(features, entry.program);
                return features;
            }
        }
        if (!this.instancePrograms[otherwise] || !this.instancePrograms[otherwise].ready) {
            this._finishProgram(otherwise, this._startProgram(otherwise));
        }
        return otherwise;
    }

    _spriteProgram (mode = 'default', effects = 0) {
        const key = `${mode}:${effects}`;
        let program = this._programs.get(key);
        if (!program) {
            program = createProgram(this.gl, ...spriteSources(mode, effects), {a_position: 0, a_texCoord: 1});
            this._programs.set(key, program);
        }
        return program;
    }

    _createPenLayer (width, height) {
        const gl = this.gl;
        if (!this._lost) {
            if (this.penTexture) {
                this._unbindPen();
                gl.deleteTexture(this.penTexture);
            }
            if (this.penFramebuffer) gl.deleteFramebuffer(this.penFramebuffer);
        }
        this.penWidth = Math.max(1, Math.round(width));
        this.penHeight = Math.max(1, Math.round(height));
        if (this._lost) {
            // No GL calls while the context is gone; the layer is made on restore.
            this.penTexture = this.penFramebuffer = this.penDepth = null;
        } else {
            this._activeTexture(SPARE_B);
            this.penTexture = createTexture(gl, this.penWidth, this.penHeight, gl.NEAREST);
            this.penFramebuffer = gl.createFramebuffer();
            this._bindFramebuffer(this.penFramebuffer);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.penTexture, 0);
            if (this.penDepth) { gl.deleteRenderbuffer(this.penDepth); this.penDepth = null; }
            this._setClearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            this._bindFramebuffer(null);
        }
        this.penSilhouette = new Silhouette();
        this.penPixels = new Uint8ClampedArray(this.penWidth * this.penHeight * 4);
        this.penSilDirty = this.penEmpty = true;
        this.penLost = true; // whatever was drawn before
        this._penSettled = false;
        this._penDeferred = null;
        this._penDirectStreak = 0;
        this._penOverlayDeferred = null;
        this._penOverlayStreak = 0;
        this._discardPenMixed();
        if (this._calm && this._calm.tex) {
            if (!this._lost) {
                gl.deleteTexture(this._calm.tex);
                if (this._calm.query) gl.deleteQuery(this._calm.query);
            }
            this._calm.tex = this._calm.query = null;
            this._calm.busy = this._calm.armed = false;
            this._calm.next = 0;
        }
    }

    _copyOldPenTexture (oldTexture) {
        // Preserve the previous pen image exactly like TurboWarp does when render quality changes.
        const gl = this.gl;
        this._bindFramebuffer(this.penFramebuffer);
        this._setViewport(this.penWidth, this.penHeight);
        const program = this._spriteProgram('default', 0);
        this._useProgram(program);
        this._bindVertexArray(this.spriteVAO);
        const locations = uniformLocations(this.gl, program, ['u_projectionMatrix', 'u_modelMatrix', 'u_skin', 'u_skinSize']);
        const projection = ortho(this.penWidth / 2, this.penWidth / -2, this.penHeight / -2, this.penHeight / 2, -1, 1, new Float32Array(16));
        const model = new Float32Array(16);
        model[0] = this.penWidth; model[5] = this.penHeight; model[10] = 1; model[15] = 1;
        gl.uniformMatrix4fv(locations.u_projectionMatrix, false, projection);
        gl.uniformMatrix4fv(locations.u_modelMatrix, false, model);
        gl.uniform2f(locations.u_skinSize, this.penWidth, this.penHeight);
        gl.uniform1i(locations.u_skin, this._bindSpare(oldTexture, this.nearestSampler));
        gl.drawArrays(gl.TRIANGLES, 0, 6);
        this._bindFramebuffer(null);
    }

    _setHQ (hq, initial = false) {
        this.stale = true;
        if (!initial) {
            this._materializePenMixed();
            this._materializePenDeferred();
            this._materializePenOverlay();
        }
        const oldTexture = this.penTexture;
        const oldFramebuffer = this.penFramebuffer;
        const oldQuality = this.penQuality;
        this.hq = !!hq;
        const quality = this.hq ? this.canvas.width / this.stageWidth : 1;
        if (!initial && quality === oldQuality) return;
        this.penQuality = quality;
        const width = Math.round(this.stageWidth * quality);
        const height = Math.round(this.stageHeight * quality);
        if (!initial && oldTexture && (width !== this.penWidth || height !== this.penHeight)) {
            this._unbindPen();
            this.penTexture = null;
            this.penFramebuffer = null;
            const empty = this.penEmpty;
            this._createPenLayer(width, height);
            this._copyOldPenTexture(oldTexture);
            this.penEmpty = empty;
            this.gl.deleteTexture(oldTexture);
            this.gl.deleteFramebuffer(oldFramebuffer);
        } else if (initial) {
            this._createPenLayer(width, height);
        }
    }

    async addCostume (globalId, data) {
        return this.costumes.addCostume(globalId, data);
    }

    // Working memory the renderer holds in the runtime's wasm memory: the pen pack, the lists of what
    // the look block saw, and the places looked at ahead. A replaced project must get all of it back,
    // and the views over the old memory must not keep it alive.
    _releaseRuntime () {
        const rt = this.rt;
        if (this._batch) {
            this._batch.release();
            this._batch = null;
        }
        if (rt) {
            this._discardPenMixed();
            if (this._penPackPtr) rt.rt_free(this._penPackPtr);
            if (this._gather) {
                const pack = this._memoryViews(rt.memory).u32[(this._gather >>> 2) + 5];
                if (pack) rt.rt_free(pack);
                rt.rt_free(this._gather);
                this._gather = 0;
            }
            if (this._sprites && this._sprites.at) rt.rt_free(this._sprites.at);
            if (this._ahead && this._ahead.at) rt.rt_free(this._ahead.at);
            if (this._look) {
                if (this._look.list) rt.rt_free(this._look.list);
                if (this._look.words) rt.rt_free(this._look.words);
            }
        }
        this._dropSparseCoverQueue();
        this.rt = null;
        this._sprites = null;
        this._cmdAddr = -1;
        this._penPackPtr = this._penPackCap = 0;
        this._penSettled = false;
        this.penWaiting = false;
        this._ahead = {at: 0, target: 0};
        if (this._look) {
            this._look.list = this._look.words = this._look.room = 0;
            this._look.pointers = null;
        }
        this._viewsBuffer = this._views = null;
    }

    // Forget the previous project: its textures, bubbles and pen marks.
    reset (width = this.stageWidth, height = this.stageHeight, projectFonts = null) {
        if (this.video) this.video.dispose();
        resetDocumentFonts(projectFonts);
        this.costumes.dispose();
        this.bubbles.dispose();
        this.costumes = new CostumeStore(this.gl, 2048, projectFonts);
        this.costumes.onSpare = () => this._activeTexture(SPARE_B);
        this.costumes.lazy = !!this.lazy;
        this.costumes.eagerSvg = !!this.eagerSvg;
        this.costumes.onOutline = () => this.forgetLook();
        this.costumes.lost = this._lost;
        this._releaseRuntime();
        this._dropProjectPrograms();
        this._resetUnits();
        this.bubbles = new BubbleStore(this.gl);
        this._queryStates.clear();
        this._forgetSeen();
        this._scene.layers.length = 0;
        this._scene.target = 0;
        this._scene.costumes = null;
        this.stale = true;
        this.setStageSize(width, height);
        this._createPenLayer(Math.round(width * this.penQuality), Math.round(height * this.penQuality));
    }

    setStageSize (width, height) {
        if (width === this.stageWidth && height === this.stageHeight) return;
        this.stageWidth = width;
        this.stageHeight = height;
        this.projection = ortho(-width / 2, width / 2, -height / 2, height / 2, -1, 1);
        this._createPenLayer(Math.round(width * this.penQuality), Math.round(height * this.penQuality));
    }

    resize (width, height) {
        this.stale = true;
        const ratio = window.devicePixelRatio || 1;
        const newWidth = Math.round(width * ratio);
        const newHeight = Math.round(height * ratio);
        if (this.canvas.width !== newWidth || this.canvas.height !== newHeight) {
            this.canvas.width = newWidth;
            this.canvas.height = newHeight;
        }
        this._setHQ(this.hq);
    }

    setHQ (hq) {
        this._setHQ(hq);
    }

    setBubble (targetPtr, text, isThink) {
        this.stale = true;
        this.bubbles.setBubble(targetPtr, text, isThink);
    }

    _memoryViews (memory) {
        const buffer = memory.buffer;
        if (this._viewsBuffer === buffer) return this._views;
        const views = {
            buffer,
            u8: new Uint8Array(buffer),
            i32: new Int32Array(buffer),
            u32: new Uint32Array(buffer),
            f32: new Float32Array(buffer),
            f64: new Float64Array(buffer)
        };
        this._viewsBuffer = buffer;
        this._views = views;
        return views;
    }

    _ensurePenPack (v, bytes) {
        if (this._penPackCap < bytes) {
            if (this._penPackPtr) this.rt.rt_free(this._penPackPtr);
            const cap = Math.max(bytes, 65536);
            this._penPackPtr = this.rt.rt_alloc(cap) >>> 0;
            this._penPackCap = this._penPackPtr ? cap : 0;
            return this._memoryViews(this.rt.memory);
        }
        return v;
    }

    // Async GPU occlusion query for repeated non-clearing pen draws (zero CPU stall).
    // Returns 1 if settled (skip draw), 2 if armed (call _penSettle after draw), 0 otherwise.
    _penAgain (k) {
        if (this._lost || !this._diffProgram) return 0;
        const gl = this.gl;
        let c = this._calm;
        if (!c) c = this._calm = {tex: null, query: null, busy: false, armed: false, next: 2};
        if (k <= 1) {
            c.busy = c.armed = false;
            c.next = 2;
        }
        if (c.busy) {
            if (!gl.getQueryParameter(c.query, gl.QUERY_RESULT_AVAILABLE)) return 0;
            c.busy = false;
            if (!gl.getQueryParameter(c.query, gl.QUERY_RESULT)) {
                this._penSettled = true;
                return 1;
            }
            c.next = k * 2;
        }
        if (k < c.next) return 0;
        // Clipping would miss the rows outside the target, which would read as unchanged.
        if (this.penWidth > this._querySize || this.penHeight > this._querySize) return 0;
        if (!c.tex) {
            this._activeTexture(SPARE_A);
            c.tex = createTexture(gl, this.penWidth, this.penHeight, gl.NEAREST);
            c.query = gl.createQuery();
        }
        this._bindFramebuffer(this.penFramebuffer);
        this._activeTexture(SPARE_A);
        gl.bindTexture(gl.TEXTURE_2D, c.tex);
        gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, this.penWidth, this.penHeight);
        c.armed = true;
        return 2;
    }

    _penSettle () {
        const c = this._calm;
        if (this._lost || !c || !c.armed) return;
        const gl = this.gl;
        c.armed = false;
        c.busy = true;
        this._useProgram(this._diffProgram);
        this._bindFramebuffer(this._queryFB);
        this._setViewport(this.penWidth, this.penHeight);
        this._activeTexture(SPARE_A);
        gl.bindTexture(gl.TEXTURE_2D, c.tex);
        this._activeTexture(SPARE_B);
        gl.bindTexture(gl.TEXTURE_2D, this.penTexture);
        this._bindVertexArray(this._emptyVAO);
        gl.beginQuery(gl.ANY_SAMPLES_PASSED, c.query);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.endQuery(gl.ANY_SAMPLES_PASSED);
        this._bindFramebuffer(null);
    }

    // A stamp whose costume's picture is not open yet has no variant to draw. Skipping it would leave
    // it out of the pen layer for good: the host resets the command buffer afterwards, and the next
    // frame may be skipped as a repeat. Hold the commands until the picture is there, as a frame
    // waits for its pictures; true when something has to be opened first.
    _penNeedsImages (v, ci) {
        const {costumes, unready} = this.costumes;
        if (!unready.size) return false;
        const {u32, f32} = v, runs = u32[ci + 6] >>> 2, runCount = u32[ci + 7], stamps = u32[ci + 3] >>> 2;
        if (!u32[ci + 4]) return false;
        let held = false;
        for (let r = 0; r < runCount; r++) {
            const ri = runs + r * 3;
            if (u32[ri] !== 1) continue;
            for (let i = u32[ri + 1], end = i + u32[ri + 2]; i < end; i++) {
                const at = stamps + (i * 16);
                if (f32[at + 12] >= 99.81) continue; // fully transparent: never drawn
                const costume = costumes[Math.round(f32[at])];
                if (costume && !costume.imageLoaded) {
                    this.costumes.open(costume);
                    held = true;
                }
            }
        }
        return held;
    }

    // True when the commands were drawn (or had nothing to draw), false when held for a picture.
    _consumePen (v, cmdPtr) {
        this.penWaiting = false;
        if (this._lost) return true; // the pen layer comes back blank; the host may reset the commands
        const ci = cmdPtr >>> 2;
        const runsPtr0 = v.u32[ci + 6];
        const runCount = v.u32[ci + 7];
        const cleared = v.i32[ci + 9];
        if (!cleared && !runCount) {
            // Keep deferred pen drawing as it is until something really needs a texture or a frame
            // is drawn. Materializing it while the whole scene is unchanged would be invisible work.
            return true;
        }
        if (cleared && !runCount) {
            this._discardPenMixed();
            this._penDeferred = null;
            this._penDirectStreak = 0;
            this._penOverlayDeferred = null;
            this._penOverlayStreak = 0;
            this._penSettled = false;
            if (this.penEmpty) return true;
            this.penChanged = this.drew = true;
            this.forgetLook();
            const gl = this.gl;
            this._bindFramebuffer(this.penFramebuffer);
            this._setViewport(this.penWidth, this.penHeight);
            this._setClearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            this.penSilDirty = this.penEmpty = true;
            this._bindFramebuffer(null);
            return true;
        }
        this.penWaiting = this._penNeedsImages(v, ci);
        if (this.penWaiting) return false;
        let plan = 0;
        const lost = this.penLost;
        this.penLost = false;
        if (!lost && this.rt) {
            plan = this.rt.rt_pen_plan();
        }
        if (plan === 1) return true; // exact repeat after clear
        if (plan !== 3) this._penSettled = false;
        else if (this._penSettled) return true;

        const lineCount0 = v.u32[ci + 1];
        const stampCount0 = v.u32[ci + 4];
        const lineOnly = !stampCount0 && this._penRunsAreLines(v, ci);
        if (cleared) {
            this._penOverlayDeferred = null;
            this._penOverlayStreak = 0;
        } else if (plan !== 0 || !lineOnly) {
            this._materializePenOverlay();
            this._penOverlayStreak = 0;
        }

        if (plan === 0 && (this._penMixedDeferred || stampCount0)) {
            this._penMixedStreak++;
            if ((this._penMixedDeferred || this._penMixedStreak >= DIRECT_MIXED_STREAK) &&
                this._appendPenMixed(v, ci, !!cleared)) return true;
        } else {
            this._penMixedStreak = 0;
        }

        let startRun = 0, skipPartial = 0;
        let needClear = !!cleared;
        if (plan === 2) {
            // Monotonic prefix after clear: keep previous pen layer and draw only newly appended tail.
            const di = (cmdPtr + 64) >>> 2;
            startRun = v.u32[di + 11]; // DRAWN_SKIP_RUNS
            skipPartial = v.u32[di + 14]; // DRAWN_SKIP_PARTIAL
            needClear = false;
        }

        const stampsPtr0 = v.u32[ci + 3];

        let settleMode = 0;
        if (plan === 3) {
            const repeatCount = v.u32[(cmdPtr + 104) >>> 2]; // DRAWN_REPEAT
            settleMode = this._penAgain(repeatCount);
            if (settleMode === 1) return true;
        }

        if (plan === 0 && !cleared && lineOnly) {
            const zoom = this._penDirectZoom();
            const cost = zoom ? this._penOverlayCost(v, ci, zoom) : Infinity;
            const overlay = this._penOverlayDeferred;
            if (overlay) {
                if (overlay.cost + cost <= DIRECT_ACCUMULATE_COST && overlay.count + lineCount0 <= DIRECT_ACCUMULATE_MAX_LINES) {
                    this._appendPenOverlay(v, ci, cost);
                    return true;
                }
                this._materializePenOverlay();
                this._penOverlayStreak = 0;
            } else if (cost <= DIRECT_ACCUMULATE_COST / 3) {
                this._penOverlayStreak++;
                if (this._penOverlayStreak >= DIRECT_ACCUMULATE_STREAK) {
                    this._startPenOverlay(v, ci, cost);
                    return true;
                }
            } else {
                this._penOverlayStreak = 0;
            }
        }
        if (plan === 0 && cleared && lineOnly) this._penDirectStreak++;
        else this._penDirectStreak = 0;
        if (this._penDirectStreak >= DIRECT_LINE_STREAK && this._canDeferPenLines(v, ci)) {
            // A clear-and-redraw frame made only of opaque lines is complete in the line buffer.
            // Keep it there and draw it straight to the canvas; the texture is made only when needed.
            this._penDeferred = {count: lineCount0};
            this._uploadLines(v, v.u32[ci], lineCount0);
            this.penChanged = this.drew = true;
            this.forgetLook();
            this.penSilDirty = true;
            this.penEmpty = false;
            return true;
        }
        this._materializePenMixed();
        this._materializePenDeferred();
        this._materializePenOverlay();

        this.penChanged = this.drew = true;
        this.forgetLook();
        this.costumes.nextPass();
        const gl = this.gl;

        // Ensure penTexture is never bound to any sticky sampler unit 0..13 while penFramebuffer is active.
        this._unbindPen();
        this._bindFramebuffer(this.penFramebuffer);
        this._setViewport(this.penWidth, this.penHeight);
        if (needClear) {
            this._setClearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            this.penSilDirty = this.penEmpty = true;
        }
        let usedStamps = false;
        const gather = this._gather ||= this.rt.rt_alloc(GATHER_BYTES) >>> 0;
        v = this._memoryViews(this.rt.memory);
        v.u32[gather >>> 2] = startRun;
        v.u32[(gather >>> 2) + 1] = skipPartial;
        for (let more = 1; more;) {
            more = this.rt.rt_pen_gather(gather, this.stageWidth * 0.5, this.stageHeight * 0.5, MOST_LINES);
            v = this._memoryViews(this.rt.memory);
            const [, , lines, lineCount, runs] = v.u32.subarray(gather >>> 2, (gather >>> 2) + 5);
            if (runs) this.penEmpty = false;
            if (lineCount) this._uploadLines(v, lines, lineCount);
            for (let r = 0; r < runs; r++) {
                const at = (gather >>> 2) + GATHERED + (r * 3), first = v.u32[at + 1], count = v.u32[at + 2];
                if (v.u32[at] === 0) {
                    this._drawLines(first, count);
                    continue;
                }
                usedStamps = true;
                this._drawStamps(stampsPtr0, first, count);
                v = this._memoryViews(this.rt.memory);
            }
        }
        // Depth is only of use within one run of stamps: spare the GPU keeping it.
        if (usedStamps && this.penDepth) gl.invalidateFramebuffer(gl.FRAMEBUFFER, this._depthAttachment);
        this._bindFramebuffer(null);
        if (settleMode === 2) this._penSettle();
        return true;
    }

    _penRunsAreLines (v, ci) {
        const runsPtr = v.u32[ci + 6], runCount = v.u32[ci + 7];
        for (let r = 0; r < runCount; r++) if (v.u32[(runsPtr >>> 2) + r * 3] !== 0) return false;
        return runCount > 0;
    }

    _penDirectZoom () {
        const zoom = this.canvas.width / this.penWidth;
        return Number.isInteger(zoom) && zoom >= 1 && this.canvas.height === this.penHeight * zoom ? zoom : 0;
    }

    _canDeferPenLines (v, ci) {
        if (this.penDirect === false) return false;
        const lineCount = v.u32[ci + 1];
        if (!lineCount || lineCount > DIRECT_LINE_LIMIT) return false;
        if (!this._penDirectZoom()) return false;
        // rt's outside count also includes invisible lines. If most lines would be culled, the
        // ordinary gather path is cheaper than uploading them all for the GPU to clip.
        if (lineCount > 1024 && v.u32[ci + 14] * 2 >= lineCount) return false;
        return this._penLinesOpaque(v.f32, v.u32[ci] >>> 2, lineCount);
    }

    _penLinesOpaque (f32, at, lineCount) {
        for (let i = 0; i < lineCount; i++) {
            const alpha = f32[at + i * FLOATS_PER_LINE + 7];
            // Associative source-over makes translucency mathematically equivalent, but intermediate
            // texture quantization changes overlapping translucent edges. Keep those on the old path.
            if (alpha !== 0 && alpha !== 1) return false;
        }
        return true;
    }

    _penOverlayCost (v, ci, zoom) {
        if (this.penDirect === false) return Infinity;
        const lineCount = v.u32[ci + 1];
        if (!lineCount || lineCount > DIRECT_ACCUMULATE_MAX_LINES) return Infinity;
        const f32 = v.f32, at = v.u32[ci] >>> 2;
        if (!this._penLinesOpaque(f32, at, lineCount)) return Infinity;
        const area = (this.penQuality * zoom) ** 2;
        let cost = lineCount * 400;
        for (let i = 0; i < lineCount; i++) {
            const j = at + i * FLOATS_PER_LINE;
            const width = f32[j + 4];
            cost += (Math.abs(f32[j + 2]) + Math.abs(f32[j + 3]) + width) * width * area;
        }
        return cost;
    }

    _startPenOverlay (v, ci, cost) {
        const count = v.u32[ci + 1], at = v.u32[ci] >>> 2;
        const data = new Float32Array(DIRECT_ACCUMULATE_MAX_LINES * FLOATS_PER_LINE);
        data.set(v.f32.subarray(at, at + count * FLOATS_PER_LINE));
        this._penOverlayDeferred = {data, count, cost, baseEmpty: this.penEmpty};
        this._penOverlayStreak = DIRECT_ACCUMULATE_STREAK;
        this.penChanged = this.drew = true;
        this.forgetLook();
        this.penSilDirty = true;
        this.penEmpty = false;
    }

    _appendPenOverlay (v, ci, cost) {
        const overlay = this._penOverlayDeferred, count = v.u32[ci + 1], at = v.u32[ci] >>> 2;
        overlay.data.set(v.f32.subarray(at, at + count * FLOATS_PER_LINE), overlay.count * FLOATS_PER_LINE);
        overlay.count += count;
        overlay.cost += cost;
        this.penChanged = this.drew = true;
        this.forgetLook();
        this.penSilDirty = true;
        this.penEmpty = false;
    }

    _penMixedCost (v, ci, zoom, fresh) {
        if (this.penDirect === false || zoom !== 1) return Infinity;
        const lineCount = v.u32[ci + 1], stampCount = v.u32[ci + 4], runCount = v.u32[ci + 7];
        if (!runCount || (!lineCount && !stampCount)) return Infinity;
        if (lineCount && !this._penLinesOpaque(v.f32, v.u32[ci] >>> 2, lineCount)) return Infinity;
        const f32 = v.f32, scale = (this.penQuality * zoom) ** 2;
        let at = v.u32[ci + 3] >>> 2, stampArea = 0;
        for (let i = 0; i < stampCount; i++, at += 16) {
            // A translucent stamp over another translucent edge rounds differently through RGBA8.
            // NaN is opaque in convertEffects, so only a positive ghost value is unsafe here.
            if (f32[at + 12] > 0) return Infinity;
            const costume = this.costumes.costumes[Math.round(f32[at])];
            if (!costume) return Infinity;
            const size = Math.abs(f32[at + 4]) / 100;
            stampArea += costume.width * costume.height * size * size * scale;
        }
        // A clear-and-redraw batch is the whole layer for one frame only: direct drawing it once is
        // already cheaper than drawing it into a texture and then drawing that texture. Cost limits
        // matter only when non-clearing commands accumulate and are replayed.
        if (fresh) return 0;
        let cost = stampCount * 30000 + stampArea;
        if (lineCount) {
            const lines = this._penOverlayCost(v, ci, zoom);
            if (!isFinite(lines)) return Infinity;
            cost += lines;
        }
        return cost;
    }

    _copyPenBatch (v, ci, cost) {
        const lineCount = v.u32[ci + 1], stampCount = v.u32[ci + 4], runCount = v.u32[ci + 7];
        const lineBytes = lineCount * 32, stampBytes = stampCount * 64, runBytes = runCount * 12;
        const bytes = lineBytes + stampBytes + runBytes;
        if (!bytes || bytes > DIRECT_MIXED_MAX_BYTES) return null;
        const lineSrc = v.u32[ci], stampSrc = v.u32[ci + 3], runSrc = v.u32[ci + 6];
        const ptr = this.rt.rt_alloc(bytes) >>> 0;
        if (!ptr) return null;
        v = this._memoryViews(this.rt.memory);
        const u8 = v.u8, stampPtr = ptr + lineBytes, runPtr = stampPtr + stampBytes;
        if (lineBytes) u8.set(u8.subarray(lineSrc, lineSrc + lineBytes), ptr);
        if (stampBytes) u8.set(u8.subarray(stampSrc, stampSrc + stampBytes), stampPtr);
        if (runBytes) u8.set(u8.subarray(runSrc, runSrc + runBytes), runPtr);
        return {ptr, bytes, linePtr: ptr, stampPtr, runPtr, lineCount, stampCount, runCount, lineBase: 0, cost};
    }

    _appendPenMixed (v, ci, cleared) {
        const zoom = this._penDirectZoom();
        if (!cleared && this._penMixedDeferred && this._penMixedDeferred.blank) {
            // As in ttw, a non-clearing pen command after a clear-and-redraw frame first makes the
            // full texture; only the small accumulation that follows stays direct.
            this._materializePenMixed();
        }
        const cost = this._penMixedCost(v, ci, zoom, cleared);
        if (!isFinite(cost)) return false;
        if (!cleared && !this._penMixedDeferred && cost > DIRECT_ACCUMULATE_COST / 3) return false;
        const batch = this._copyPenBatch(v, ci, cost);
        if (!batch) return false;
        if (cleared) {
            // The clear erases deferred lines too; drawing them into a texture first would be waste.
            this._penDeferred = null;
            this._penDirectStreak = 0;
            this._penOverlayDeferred = null;
            this._penOverlayStreak = 0;
        } else {
            this._materializePenDeferred();
            this._materializePenOverlay();
        }
        let mixed = this._penMixedDeferred;
        if (mixed && cleared) {
            this._freePenMixedBatches(mixed);
            mixed = null;
            this._penMixedDeferred = null;
        }
        if (!mixed) {
            mixed = {
                batches: [], cost: 0, lineCount: 0, stampCount: 0,
                blank: cleared,
                baseEmpty: cleared ? true : this.penEmpty
            };
            this._penMixedDeferred = mixed;
        }
        mixed.batches.push(batch);
        mixed.cost += cost;
        mixed.lineCount += batch.lineCount;
        mixed.stampCount += batch.stampCount;
        this._penMixedStreak = DIRECT_MIXED_STREAK;
        this.penChanged = this.drew = true;
        this.forgetLook();
        this.penSilDirty = true;
        this.penEmpty = false;
        if (mixed.cost > DIRECT_ACCUMULATE_COST || mixed.batches.length > DIRECT_MIXED_MAX_BATCHES) this._materializePenMixed();
        return true;
    }

    _freePenMixedBatches (mixed) {
        if (this.rt) for (const batch of mixed.batches) this.rt.rt_free(batch.ptr);
        mixed.batches.length = 0;
    }

    _discardPenMixed () {
        const mixed = this._penMixedDeferred;
        if (!mixed) return;
        this._penMixedDeferred = null;
        this._penMixedStreak = 0;
        this._freePenMixedBatches(mixed);
    }

    _uploadMixedLines (mixed) {
        if (!mixed.lineCount) return;
        if (!this.lineDataBuffer) this._initLine();
        const gl = this.gl;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.lineDataBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, mixed.lineCount * LINE_BYTES, gl.STREAM_DRAW);
        let base = 0;
        for (const batch of mixed.batches) {
            batch.lineBase = base;
            if (batch.lineCount) {
                const v = this._memoryViews(this.rt.memory);
                gl.bufferSubData(gl.ARRAY_BUFFER, base * LINE_BYTES, v.f32, batch.linePtr >>> 2, batch.lineCount * FLOATS_PER_LINE);
                base += batch.lineCount;
            }
        }
    }

    _replayPenMixed (mixed, flipY, directZoom) {
        this._uploadMixedLines(mixed);
        let usedStamps = false;
        for (const batch of mixed.batches) {
            let v = this._memoryViews(this.rt.memory);
            for (let r = 0, at = batch.runPtr >>> 2; r < batch.runCount; r++, at += 3) {
                const first = v.u32[at + 1], count = v.u32[at + 2];
                if (!count) continue;
                if (v.u32[at] === 0) {
                    if (batch.lineCount) this._drawLines(batch.lineBase + first, count, flipY, directZoom);
                } else {
                    usedStamps = true;
                    this._drawStamps(batch.stampPtr, first, count, flipY < 0);
                    v = this._memoryViews(this.rt.memory);
                }
            }
        }
        return usedStamps;
    }

    _drawPenMixedDirect (fbScaleX, fbScaleY) {
        const mixed = this._penMixedDeferred;
        if (!mixed) return;
        this.flush();
        if (!mixed.blank && !mixed.baseEmpty) {
            this._drawPenLayer(fbScaleX, fbScaleY);
            this.flush();
        }
        const px = this._placeX, py = this._placeY, ox = this._placeOx, oy = this._placeOy;
        this._replayPenMixed(mixed, -1, 1);
        this._placeX = px; this._placeY = py; this._placeOx = ox; this._placeOy = oy;
    }

    _materializePenMixed () {
        const mixed = this._penMixedDeferred;
        if (!mixed) return false;
        this._penMixedDeferred = null;
        this._penMixedStreak = 0;
        if (this._lost || !this.penFramebuffer) {
            this._freePenMixedBatches(mixed);
            return true;
        }
        const px = this._placeX, py = this._placeY, ox = this._placeOx, oy = this._placeOy;
        const gl = this.gl;
        this._unbindPen();
        this._bindFramebuffer(this.penFramebuffer);
        this._setViewport(this.penWidth, this.penHeight);
        if (mixed.blank) {
            this._setClearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
        }
        const usedStamps = this._replayPenMixed(mixed, 1, 0);
        if (usedStamps && this.penDepth) gl.invalidateFramebuffer(gl.FRAMEBUFFER, this._depthAttachment);
        this._bindFramebuffer(null);
        this._placeX = px; this._placeY = py; this._placeOx = ox; this._placeOy = oy;
        this._freePenMixedBatches(mixed);
        this.penSilDirty = true;
        this.penEmpty = false;
        this._penSettled = false;
        return true;
    }

    _uploadOverlayLines (overlay) {
        if (!this.lineDataBuffer) this._initLine();
        const gl = this.gl;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.lineDataBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, overlay.data, gl.STREAM_DRAW, 0, overlay.count * FLOATS_PER_LINE);
    }

    _drawPenOverlay (flipY, directZoom) {
        const overlay = this._penOverlayDeferred;
        if (!overlay || !overlay.count) return;
        this._uploadOverlayLines(overlay);
        this._drawLines(0, overlay.count, flipY, directZoom);
    }

    _materializePenOverlay () {
        const overlay = this._penOverlayDeferred;
        if (!overlay) return false;
        this._penOverlayDeferred = null;
        this._penOverlayStreak = 0;
        if (this._lost || !this.penFramebuffer) return true;
        const gl = this.gl;
        this._unbindPen();
        this._bindFramebuffer(this.penFramebuffer);
        this._setViewport(this.penWidth, this.penHeight);
        if (overlay.count) {
            this._uploadOverlayLines(overlay);
            this._drawLines(0, overlay.count, 1);
        }
        this._bindFramebuffer(null);
        this.penSilDirty = true;
        if (overlay.count) this.penEmpty = false;
        this._penSettled = false;
        return true;
    }

    // The deferred clear-and-redraw batch is the whole pen layer. Make the texture only when the old
    // path needs it: accumulated drawing, readback for color tests, quality changes, or a quiet frame.
    _materializePenDeferred () {
        const deferred = this._penDeferred;
        if (!deferred) return false;
        this._penDeferred = null;
        if (this._lost || !this.penFramebuffer) return true;
        const gl = this.gl;
        this._unbindPen();
        this._bindFramebuffer(this.penFramebuffer);
        this._setViewport(this.penWidth, this.penHeight);
        this._setClearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (deferred.count) this._drawLines(0, deferred.count, 1);
        this._bindFramebuffer(null);
        this.penSilDirty = true;
        this.penEmpty = !deferred.count;
        this._penSettled = false;
        return true;
    }

    flushPen (memory, cmdPtr) {
        return this._consumePen(this._memoryViews(memory), cmdPtr);
    }

    // All lines of a frame in one go: writing between draws into a buffer that the GPU still reads makes it wait or copy.
    _uploadLines (v, at, count) {
        if (!this.lineDataBuffer) this._initLine();
        const gl = this.gl;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.lineDataBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, v.f32, gl.STREAM_DRAW, at >>> 2, count * FLOATS_PER_LINE);
    }

    _drawLines (first, count, flipY = 1, directZoom = 0) {
        const gl = this.gl, byteOffset = first * LINE_BYTES;
        if (!this.lineProgram) this._initLine();
        const block = flipY < 0 && directZoom > 1;
        if (block) this._initLineBlock();
        if (this._lineAttribOffset !== byteOffset) {
            this._bindVertexArray(this.lineVAO);
            gl.bindBuffer(gl.ARRAY_BUFFER, this.lineDataBuffer);
            gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, LINE_BYTES, byteOffset + 24);
            gl.vertexAttribPointer(2, 2, gl.FLOAT, false, LINE_BYTES, byteOffset + 16);
            gl.vertexAttribPointer(3, 4, gl.FLOAT, false, LINE_BYTES, byteOffset);
            gl.vertexAttribPointer(4, 1, gl.FLOAT, false, LINE_BYTES, byteOffset + 28);
            this._lineAttribOffset = byteOffset;
        }
        const program = block ? this.lineBlockProgram : this.lineProgram;
        const uniforms = block ? this.lineBlockUniforms : this.lineUniforms;
        this._useProgram(program);
        gl.uniform2f(uniforms.u_stageSize, this.penWidth, this.penHeight);
        gl.uniform1f(uniforms.u_penQuality, this.penQuality);
        gl.uniform1f(uniforms.u_flipY, flipY);
        if (block) gl.uniform1f(uniforms.u_zoom, directZoom);
        this._bindVertexArray(this.lineVAO);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
        this.drawStats.drawCalls++;
        this.drawStats.lines += count;
        this.penSilDirty = true;
    }

    _targetState (v, ptr, out = {}) {
        const fi = ptr >>> 3, ii = ptr >>> 2, f64 = v.f64, i32 = v.i32, raw = out.rawEffects;
        out.x = f64[fi];
        out.y = f64[fi + 1];
        out.direction = f64[fi + 2];
        out.size = f64[fi + 3];
        raw[0] = f64[fi + 5]; raw[1] = f64[fi + 6]; raw[2] = f64[fi + 7]; raw[3] = f64[fi + 8];
        raw[4] = f64[fi + 9]; raw[5] = f64[fi + 10]; raw[6] = f64[fi + 11];
        out.costumeIndex = i32[ii + 24];
        out.visible = !!i32[ii + 25];
        out.rotationStyle = i32[ii + 27];
        out.spriteIndex = i32[ii + 28];
        out.isStage = !!i32[ii + 31];
        out.costumeBase = i32[ii + 47];
        out.costumeCount = i32[ii + 48];
        out.globalCostume = out.costumeBase + out.costumeIndex;
        return out;
    }

    _newTargetState () {
        return {rawEffects: new Float64Array(7), fx: new Float64Array(7), affine: new Affine(), bounds: new Bounds()};
    }

    _prepareCostumeState (state, costume, fbScaleX = 1, fbScaleY = 1) {
        let direction = state.direction;
        let sx = state.size, sy = state.size;
        if (state.rotationStyle === 2) direction = 90;
        else if (state.rotationStyle === 1) {
            direction = 90;
            sx = (state.direction < 0 ? -1 : 1) * state.size;
        }
        state.costume = costume;
        state.stageHQ = this.hq;
        state.fbScaleX = fbScaleX;
        state.fbScaleY = fbScaleY;
        state.renderDirection = direction;
        state.scaleX = sx;
        state.scaleY = sy;
        state.mask = convertEffects(state.rawEffects, state.fx);
        state.drawableScaleX = sx * fbScaleX;
        state.drawableScaleY = sy * fbScaleY;
        computeDrawableAffine(
            state.affine, state.x, state.y, direction, sx, sy,
            costume.width, costume.height, costume.centerX, costume.centerY, this.hq
        );
        aabbFromAffine(state.affine, state.bounds);
        state.nearest = this.costumes.useNearest(costume, state.drawableScaleX, state.drawableScaleY, direction, state.mask);
        return state;
    }

    /** Draws every picture that waits in the batch. */
    flush () { if (this._batch) this._batch.draw(); }

    // Marks in the depth buffer what the pictures of this batch hide.
    _drawSolids (data, from, count) {
        const gl = this.gl;
        if (this._glFramebuffer === this.penFramebuffer && !this.penDepth) {
            this.penDepth = gl.createRenderbuffer();
            gl.bindRenderbuffer(gl.RENDERBUFFER, this.penDepth);
            gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, this.penWidth, this.penHeight);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, this.penDepth);
        }
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LESS);
        gl.clear(gl.DEPTH_BUFFER_BIT);
        gl.colorMask(false, false, false, false);
        this._useProgram(this.solidProgram);
        if (this._solidPx !== this._placeX || this._solidPy !== this._placeY || this._solidOx !== this._placeOx || this._solidOy !== this._placeOy) {
            gl.uniform4f(this.solidPlaceLoc, this._placeX, this._placeY, this._placeOx, this._placeOy);
            this._solidPx = this._placeX; this._solidPy = this._placeY; this._solidOx = this._placeOx; this._solidOy = this._placeOy;
        }
        this._bindVertexArray(this.solidVAO);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.solidBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW, from, count * SOLID_STRIDE);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
        gl.colorMask(true, true, true, true);
        gl.depthMask(false);
        this.drawStats.drawCalls++;
    }

    _drawInstances (features, unit, first, count) {
        const gl = this.gl;
        let entry = this.instancePrograms[features];
        if (!entry || !entry.ready) {
            this._finishProgram(features, this._startProgram(features));
            entry = this.instancePrograms[features];
        }
        this._useProgram(entry.program);
        if (entry.px !== this._placeX || entry.py !== this._placeY || entry.ox !== this._placeOx || entry.oy !== this._placeOy) {
            gl.uniform4f(entry.placeLoc, this._placeX, this._placeY, this._placeOx, this._placeOy);
            entry.px = this._placeX; entry.py = this._placeY; entry.ox = this._placeOx; entry.oy = this._placeOy;
        }
        if ((features & SINGLE) !== 0 && entry.skinUnit !== unit) {
            gl.uniform1i(entry.skinLoc, unit);
            entry.skinUnit = unit;
        }
        this._instancesFrom(first);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, count);
        this.drawStats.drawCalls++;
    }

    _drawStamps (stampsPtr, first, count, direct = false) {
        const q = this.penQuality, halfW = this.stageWidth * 0.5, halfH = this.stageHeight * 0.5;
        const invPenW = 1 / this.penWidth, invPenH = 1 / this.penHeight;
        // The stamp viewport + ortho projection algebraically cancels to a single per-run clip transform.
        this._placeX = (2 * q) * invPenW;
        this._placeY = ((direct ? 2 : -2) * q) * invPenH;
        this._placeOx = ((this.stageWidth * q) * invPenW) - 1;
        this._placeOy = ((this.stageHeight * q) * invPenH) - 1;
        for (let at = first, end = first + count; at < end; at += STAMPS_AT_ONCE) {
            const part = Math.min(STAMPS_AT_ONCE, end - at);
            this._ensurePenPack(null, part * 80);
            if (!this._penPackPtr) break;
            const kept = this.rt.rt_pen_prep_stamps(stampsPtr, at, part, halfW, halfH, q, this.hq ? 1 : 0, this._penPackPtr);
            // Its image is still decoding: look again next frame.
            if (this._batch.add(this._penPackPtr, 0, kept, 80)) this.penLost = true;
            this.drawStats.stamps += kept;
        }
        this.flush();
        this.penSilDirty = true;
    }

    _drawQuad (texture, width, height, centerX, centerY, x, y, scaleX, scaleY, nearest = true) {
        const gl = this.gl;
        const program = this._spriteProgram('default', 0);
        let locations = this._quadUniforms.get(program);
        if (!locations) {
            locations = uniformLocations(gl, program, ['u_projectionMatrix', 'u_modelMatrix', 'u_skin', 'u_skinSize']);
            this._quadUniforms.set(program, locations);
        }
        const affine = this._affine;
        computeDrawableAffine(affine, x, y, 90, scaleX, scaleY, width, height, centerX, centerY, true);
        const model = this._quadModel;
        model[0] = affine.m0; model[1] = affine.m1; model[4] = affine.m4; model[5] = affine.m5;
        model[2] = 0; model[3] = 0; model[6] = 0; model[7] = 0;
        model[8] = 0; model[9] = 0; model[10] = 1; model[11] = 0;
        model[12] = affine.m12; model[13] = affine.m13; model[14] = 0; model[15] = 1;
        this._useProgram(program);
        gl.uniformMatrix4fv(locations.u_projectionMatrix, false, this.projection);
        gl.uniformMatrix4fv(locations.u_modelMatrix, false, model);
        gl.uniform2f(locations.u_skinSize, width, height);
        gl.uniform1i(locations.u_skin, this._bindSpare(texture, nearest ? this.nearestSampler : this.linearSampler));
        this._bindVertexArray(this.spriteVAO);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
        this.drawStats.drawCalls++;
    }

    // Whether the waiting pen commands leave the pen layer other than it is. Projects that wipe and
    // draw a whole scene each frame often draw the same one again.

    // Whether every target looks as it did in the frame before. Scripts often set things to what they
    // are already.
    _unchanged (targetPtrs) {
        const many = targetPtrs.length, mem = this._sprites, rt = this.rt;
        if (!rt) return false;
        if (!mem.at || mem.room < many) {
            if (mem.at) rt.rt_free(mem.at);
            const room = Math.max(64, many * 2);
            mem.at = rt.rt_alloc(8 + (room * (4 + 112 + 96))) >>> 0;
            mem.room = mem.at ? room : 0;
            mem.records = mem.at;
            mem.seen = mem.records + (room * 96);
            mem.list = mem.seen + 8 + (room * 112);
            mem.pointers = null;
            this._memoryViews(rt.memory).i32[mem.seen >>> 2] = -1;
        }
        if (mem.pointers !== targetPtrs) {
            this._memoryViews(rt.memory).u32.set(targetPtrs, mem.list >>> 2);
            mem.pointers = targetPtrs;
        }
        return rt.rt_sprites_same(mem.list, many, mem.seen) === 1;
    }

    /** Null if everything this frame shows can be drawn, else a promise for when it can. */
    missingImages (memory, cmdPtr, targetPtrs) {
        const {costumes, unready} = this.costumes;
        if (!unready.size) return null;
        const v = this._memoryViews(memory), {i32, u32, f32} = v, ci = cmdPtr >>> 2, wanted = new Set();
        const want = costume => { if (costume && !costume.imageLoaded) wanted.add(costume); };
        for (const ptr of targetPtrs) {
            const ii = ptr >>> 2;
            if (i32[ii + 25] || i32[ii + 31]) want(costumes[i32[ii + 47] + i32[ii + 24]]);
        }
        for (let i = 0, at = u32[ci + 3] >>> 2; i < u32[ci + 4]; i++, at += 16) want(costumes[Math.round(f32[at])]);
        if (!wanted.size) return null;
        return Promise.all([...wanted].map(costume => this.costumes.open(costume)));
    }

    // Async GPU check for whether every texel of a variant is fully opaque (alpha == 1.0).
    // Never stalls the CPU; result is read on a later frame once available.
    _isFullSolid (variant) {
        if (this._lost || !variant || variant.partial) return false;
        if (variant.fullSolid !== undefined) return variant.fullSolid;
        const gl = this.gl;
        if (variant._solidQuery) {
            if (!gl.getQueryParameter(variant._solidQuery, gl.QUERY_RESULT_AVAILABLE)) return false;
            variant.fullSolid = !gl.getQueryParameter(variant._solidQuery, gl.QUERY_RESULT);
            gl.deleteQuery(variant._solidQuery);
            variant._solidQuery = null;
            return variant.fullSolid;
        }
        if ((variant._solidSeen = (variant._solidSeen || 0) + 1) < 3) return false;
        const q = this._clearQuery, size = this._querySize;
        const w = variant.width, h = variant.height;
        // Clipping would miss the texels outside the target, which would read as opaque.
        if (!q || !size || w > size || h > size) return variant.fullSolid = false;
        this._bindFramebuffer(this._queryFB);
        this._setViewport(w, h);
        this._useProgram(q.program);
        const ox = Math.round(variant.u * variant.textureWidth);
        const oy = Math.round(variant.v * variant.textureHeight);
        gl.uniform2i(q.originLoc, ox, oy);
        this._activeTexture(SPARE_B);
        gl.bindTexture(gl.TEXTURE_2D, variant.texture);
        this._bindVertexArray(this._emptyVAO);
        const query = variant._solidQuery = gl.createQuery();
        gl.beginQuery(gl.ANY_SAMPLES_PASSED, query);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.endQuery(gl.ANY_SAMPLES_PASSED);
        this._bindFramebuffer(null);
        return false;
    }

    // A variant can only prove a costume-wide cover when it holds the whole costume at full
    // resolution or larger. A smaller SVG mip can drop a thin line completely; using it here would
    // be fast but wrong. Bitmaps are already their full pixels at level 0.
    _sparseVariantUsable (costume, variant) {
        if (!costume || !variant || variant.dropped || variant.partial || !variant.texture || variant.width <= 0 || variant.height <= 0) return false;
        if (costume.type === 'bitmap') return variant.width === costume.pixelWidth && variant.height === costume.pixelHeight;
        return variant.level >= 8;
    }

    /** True when the cover is queued or in flight; false when the caller must use the CPU path. */
    _askSparseCover (costume, variant) {
        if (this._lost || this._coverGPUOff || costume.cover || !this._sparseVariantUsable(costume, variant)) return false;
        if (costume._gpuCover) return true;
        const entry = {costume, variant, batch: this._batch};
        costume._gpuCover = entry;
        this._coverAsks.push(entry);
        return true;
    }

    _dropSparseCoverQueue () {
        const forget = entry => { if (entry.costume._gpuCover === entry) entry.costume._gpuCover = null; };
        for (const entry of this._coverAsks) forget(entry);
        this._coverAsks.length = 0;
        if (this._coverLook) {
            for (const entry of this._coverLook.list) forget(entry);
            this._coverLook.list.length = 0;
        }
    }

    // A texture evicted before its turn cannot be inspected later. Answers already drawn into the
    // pixel-pack buffer may still finish: they no longer need the texture.
    _dropSparseVariant (variant) {
        for (let i = this._coverAsks.length - 1; i >= 0; i--) {
            const entry = this._coverAsks[i];
            if (entry.variant !== variant) continue;
            if (entry.costume._gpuCover === entry) entry.costume._gpuCover = null;
            this._coverAsks.splice(i, 1);
        }
    }

    _makeCoverLook () {
        if (this._coverGPUOff) return null;
        if (this._coverLook) return this._coverLook;
        const gl = this.gl, width = SPARSE_CELLS * SPARSE_LOOK;
        let program = null, fb = null, rb = null, buffer = null;
        try {
            program = createProgram(gl, FULL_VERT, SPARSE_COVER_FRAG);
            fb = gl.createFramebuffer();
            rb = gl.createRenderbuffer();
            gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
            gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, width, SPARSE_CELLS);
            this._bindFramebuffer(fb);
            gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);
            if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('sparse cover target incomplete');
            buffer = gl.createBuffer();
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
            const data = new Uint8Array(width * SPARSE_CELLS * 4);
            gl.bufferData(gl.PIXEL_PACK_BUFFER, data.length, gl.STREAM_READ);
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
            this._useProgram(program);
            gl.uniform1i(gl.getUniformLocation(program, 'u_tex'), SPARE_B);
            this._coverLook = {
                program, fb, rb, buffer, data, list: [], sync: null,
                originLoc: gl.getUniformLocation(program, 'u_origin'),
                sizeLoc: gl.getUniformLocation(program, 'u_size'),
                x0Loc: gl.getUniformLocation(program, 'u_x0')
            };
        } catch (error) {
            if (program) gl.deleteProgram(program);
            if (fb) gl.deleteFramebuffer(fb);
            if (rb) gl.deleteRenderbuffer(rb);
            if (buffer) gl.deleteBuffer(buffer);
            this._coverGPUOff = true;
            this._dropSparseCoverQueue();
        }
        this._bindFramebuffer(null);
        return this._coverLook;
    }

    _finishSparseCover (entry, data, slot) {
        if (entry.costume._gpuCover === entry) entry.costume._gpuCover = null;
        if (entry.batch !== this._batch || entry.costume.cover) return;
        entry.costume.cover = sparseCover(data, slot);
        entry.batch.cover(entry.costume);
    }

    // Sends up to SPARSE_LOOK pictures through the GPU grid test, and picks up the previous batch
    // when its fence says the pixel-pack copy is ready. Nothing waits for the GPU here: a costume
    // whose answer is not in yet simply has no cover, so the existing path draws it whole.
    _pollSparseCovers () {
        if (this._lost) return;
        const gl = this.gl;
        let look = this._coverLook;
        if (look && look.sync) {
            if (gl.getSyncParameter(look.sync, gl.SYNC_STATUS) !== gl.SIGNALED) return;
            gl.deleteSync(look.sync);
            look.sync = null;
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, look.buffer);
            gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, look.data);
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
            const list = look.list.splice(0);
            for (let i = 0; i < list.length; i++) this._finishSparseCover(list[i], look.data, i);
        }
        if (!this._coverAsks.length) return;
        look = this._makeCoverLook();
        if (!look || look.sync) return;
        const list = [];
        while (this._coverAsks.length && list.length < SPARSE_LOOK) {
            const entry = this._coverAsks.shift();
            const {costume, variant, batch} = entry;
            if (costume._gpuCover !== entry) continue;
            if (costume.cover || batch !== this._batch || !this._sparseVariantUsable(costume, variant)) {
                costume._gpuCover = null;
                continue;
            }
            list.push(entry);
        }
        if (!list.length) return;
        this._bindFramebuffer(look.fb);
        this._useProgram(look.program);
        gl.disable(gl.BLEND);
        this._bindVertexArray(this._emptyVAO);
        for (let i = 0; i < list.length; i++) {
            const {variant} = list[i];
            this._bindSpare(variant.texture, this.linearSampler);
            gl.uniform2i(look.originLoc, Math.round(variant.u * variant.textureWidth), Math.round(variant.v * variant.textureHeight));
            gl.uniform2i(look.sizeLoc, Math.round(variant.uw * variant.textureWidth), Math.round(variant.vh * variant.textureHeight));
            gl.uniform1i(look.x0Loc, i * SPARSE_CELLS);
            gl.viewport(i * SPARSE_CELLS, 0, SPARSE_CELLS, SPARSE_CELLS);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
        // The direct viewport calls above are outside the renderer's 0,0 viewport cache.
        this._glViewportW = this._glViewportH = -1;
        gl.enable(gl.BLEND);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, look.buffer);
        gl.readPixels(0, 0, SPARSE_CELLS * SPARSE_LOOK, SPARSE_CELLS, gl.RGBA, gl.UNSIGNED_BYTE, 0);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        this._bindFramebuffer(null);
        look.list = list;
        look.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        if (!look.sync) {
            for (const entry of list) if (entry.costume._gpuCover === entry) entry.costume._gpuCover = null;
            look.list.length = 0;
            this._coverGPUOff = true;
        }
    }

    drawFrame (memory, cmdPtr, targetPtrs) {
        // Nothing can be drawn into a lost context. The host still resets its pen commands and clears
        // the dirty marks, so the scripts run on as if the frame had been drawn; stale stays set for
        // the first frame after the restore.
        if (this._lost) return true;
        this._pollSparseCovers();
        this.costumes.nextPass();
        if (this._batch) this._batch.frame(this.costumes.time);
        this.drawStats.drawCalls = 0;
        this.drawStats.stamps = 0;
        this.drawStats.lines = 0;
        if (!this._consumePen(this._memoryViews(memory), cmdPtr)) return false;
        // Afterwards only: room for the pen commands can make the memory grow, and views of before see nothing.
        // The browser keeps showing the last picture as long as nothing is drawn.
        if (this._unchanged(targetPtrs) && !this.stale && !this.penChanged) return true;
        const penAdvanced = this.penChanged;
        this.stale = this.penChanged = false;
        this.drew = true;

        const fbScaleX = this.canvas.width / this.stageWidth;
        const fbScaleY = this.canvas.height / this.stageHeight;
        const placeX = 2 / this.stageWidth, placeY = 2 / this.stageHeight;
        const halfW = this.stageWidth * 0.5, halfH = this.stageHeight * 0.5;
        // Without a project there are no sprites, only the empty stage.
        const records = this.rt ? this._sprites.records : 0;
        const count = this.rt ? this.rt.rt_sprites_prep(this._sprites.list, targetPtrs.length, halfW, halfH, fbScaleX, fbScaleY, this.hq ? 1 : 0, records) : 0;
        const v = this._memoryViews(memory), {u32} = v;

        // The topmost opaque sprite over the whole stage hides everything behind it: the clear, the backdrop and the pen.
        // The stage comes first in the order; the pen layer lies just above it.
        let first = 0, stage = 0, covered = false;
        for (let i = 0, o = (records >>> 2) + 15; i < count; i++, o += 24) {
            const flags = u32[o];
            if ((flags & 8) !== 0) stage = i + 1;
            if ((flags & 2048) === 0) continue;
            const costume = this.costumes.costumes[u32[o - 1]];
            const variant = costume && this.costumes.variantFor(costume, v.f64[(o - 15 >>> 1) + 10], v.f64[(o - 15 >>> 1) + 11]);
            if (variant && this._isFullSolid(variant)) {
                first = i;
                covered = true;
            }
        }

        const gl = this.gl;
        this._bindFramebuffer(null);
        this._setViewport(this.canvas.width, this.canvas.height);
        if (!covered) {
            this._setClearColor(BG[0] * BG[3], BG[1] * BG[3], BG[2] * BG[3], BG[3]);
            gl.clear(gl.COLOR_BUFFER_BIT);
        }

        this._placeX = placeX;
        this._placeY = placeY;
        this._placeOx = 0;
        this._placeOy = 0;
        if (first < stage && this._batch.add(records, first, stage, 96)) this.stale = true;
        // While the pen layer is empty or hidden there is nothing to draw for it.
        if (first < stage || !covered) {
            if (this.video) this.video.draw(fbScaleX, fbScaleY);
            const directZoom = this._penDirectZoom();
            if (!penAdvanced && (this._penMixedDeferred || this._penDeferred || this._penOverlayDeferred)) {
                // The pen did not change in this frame. As in ttw, prefer the reusable texture to
                // replaying deferred commands; materialize only now that a frame is really drawn.
                // Finish the backdrop on the canvas first: stamp materialization uses the same batch.
                this.flush();
                this._materializePenMixed();
                this._materializePenDeferred();
                this._materializePenOverlay();
                this._setViewport(this.canvas.width, this.canvas.height);
            }
            if (this._penMixedDeferred && directZoom === 1) {
                // Mixed pen commands keep their order behind the sprites too, but stamps are only
                // exact at the pen layer's own pixel grid.
                this._drawPenMixedDirect(fbScaleX, fbScaleY);
            } else if (this._penDeferred && directZoom) {
                // The batch is ordered. Finish everything below the pen, draw the lines in place,
                // then let the sprites above it batch as usual.
                this.flush();
                this._drawLines(0, this._penDeferred.count, -1, directZoom);
            } else if (this._penOverlayDeferred && directZoom) {
                this.flush();
                if (!this._penOverlayDeferred.baseEmpty) {
                    this._drawPenLayer(fbScaleX, fbScaleY);
                    this.flush();
                }
                this._drawPenOverlay(-1, directZoom);
            } else {
                if (this._penMixedDeferred || this._penDeferred || this._penOverlayDeferred) {
                    this.flush();
                    this._materializePenMixed();
                    this._materializePenDeferred();
                    this._materializePenOverlay();
                    this._setViewport(this.canvas.width, this.canvas.height);
                }
                if (!this.penEmpty) this._drawPenLayer(fbScaleX, fbScaleY);
            }
        }
        if (this._batch && this._batch.add(records, Math.max(first, stage), count, 96)) this.stale = true;
        this.flush();
        this._drawBubbles(v, targetPtrs, fbScaleX, fbScaleY);
        this.drawStats.totalDrawCalls += this.drawStats.drawCalls;
        this.drawStats.totalStamps += this.drawStats.stamps;
        this.drawStats.totalLines += this.drawStats.lines;
        return true;
    }

    _drawPenLayer (fbScaleX, fbScaleY) {
        // Together with the backdrop and the sprites, in one draw where possible.
        const hu = 0.5 / this.penWidth, hv = 0.5 / this.penHeight;
        this._batch.addLayer(this.stageWidth, this.stageHeight, hu, hv, fbScaleX >= 1 && fbScaleY >= 1);
    }

    _drawBubbles (v, targetPtrs, fbScaleX, fbScaleY) {
        if (!this.bubbles.bubbles.size) return;
        const bounds = this._bubbleBounds ||= new Bounds();
        for (const ptr of targetPtrs) {
            if (!this.bubbles.bubbles.has(ptr)) continue;
            const state = this._prepareQueryTarget(v, ptr);
            if (!state.visible) continue;
            // A bubble sits beside the top 8 pixels of the sprite's outline.
            if (state.costume) {
                this._readyOutline(state);
                tightBounds(state, state.silhouette, bounds, 8);
            } else {
                bounds.left = bounds.right = state.x;
                bounds.bottom = bounds.top = state.y;
            }
            const layout = this.bubbles.layout(ptr, bounds, this.stageWidth, this.stageHeight);
            if (!layout) continue;
            const scale = Math.max(fbScaleX, fbScaleY) * 100;
            this._activeTexture(SPARE_B);
            const texture = this.bubbles.textureFor(ptr, scale);
            if (texture) this._drawQuad(texture, layout.width, layout.height, 0, 0, layout.x, layout.y, 100, 100, true);
        }
    }

    // True while the GPU still has two drawn frames to finish. Going on would only pile up work that
    // reaches the screen later and later.
    isBehind () {
        if (this._lost) return false;
        const gl = this.gl, waiting = this.fences;
        while (waiting.length && gl.clientWaitSync(waiting[0], 0, 0) !== gl.TIMEOUT_EXPIRED) gl.deleteSync(waiting.shift());
        return waiting.length >= 2;
    }

    // Marks the end of a frame for isBehind, if anything was drawn in it.
    submit () {
        if (this._lost) { this.drew = false; return; }
        if (!this.drew) return;
        this.drew = false;
        const gl = this.gl;
        this.fences.push(gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0));
        gl.flush();
    }

    finish () {
        if (this._lost) return;
        const gl = this.gl;
        const pixel = this._finishPixel || (this._finishPixel = new Uint8Array(4));
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    }

    screenshot () {
        return this.canvas.toDataURL('image/png');
    }

    _updatePenSilhouette () {
        if (this._lost || !this.penSilDirty) return;
        this._materializePenMixed();
        this._materializePenDeferred();
        this._materializePenOverlay();
        const gl = this.gl;
        this._bindFramebuffer(this.penFramebuffer);
        gl.readPixels(0, 0, this.penWidth, this.penHeight, gl.RGBA, gl.UNSIGNED_BYTE, this.penPixels);
        this._bindFramebuffer(null);
        this.penSilhouette.updatePixels(this.penWidth, this.penHeight, this.penPixels, true);
        this.penSilDirty = false;
        this.penReads++;
    }

    // The result array is reused by the next call.
    _localPosition (state, x, y) {
        const a = state.affine, out = this._position;
        let lx = Math.fround(0.5 - a.inverseX(x, y));
        let ly = Math.fround(a.inverseY(x, y) + 0.5);
        if (Math.abs(lx) < 1e-6) lx = 0;
        if (Math.abs(ly) < 1e-6) ly = 0;
        if (state.mask !== 0 && lx >= 0 && lx < 1 && ly >= 0 && ly < 1) {
            transformPoint(state.fx, state.mask, state.costume.width, state.costume.height, lx, ly, this._local);
            lx = Math.fround(this._local[0]); ly = Math.fround(this._local[1]);
        }
        out[0] = lx; out[1] = ly;
        return out;
    }

    _touchingCostume (state, x, y) {
        const local = this._localPosition(state, x, y);
        const silhouette = state.silhouette;
        if (!silhouette) return false;
        const vec = local;
        return state.nearestCPU ? silhouette.isTouchingNearest(vec) : silhouette.isTouchingLinear(vec);
    }

    _sampleCostume (state, x, y, dst, mask = state.mask) {
        const local = this._localPosition(state, x, y);
        if (local[0] < 0 || local[1] < 0 || local[0] > 1 || local[1] > 1) return dst.fill(0);
        const silhouette = state.silhouette;
        if (!silhouette) return dst.fill(0);
        silhouette.colorAtNearest(local, dst);
        if (!mask) return dst;
        return transformColor(state.fx, mask, dst);
    }

    // Projects read images by asking "touching color" for every pixel, so states are kept and only
    // what changed since the last question is recomputed.
    _prepareQueryTarget (v, ptr) {
        let state = this._queryStates.get(ptr);
        if (!state) {
            state = this._newTargetState();
            state.costume = null;
            state.snapped = new Bounds();
            this._queryStates.set(ptr, state);
        }
        const f = v.f64, n = v.i32, fi = ptr >>> 3, ii = ptr >>> 2, e = state.rawEffects;
        const costume = this.costumes.costumes[n[ii + 47] + n[ii + 24]];
        if (costume && state.costume === costume && state.direction === f[fi + 2] && state.size === f[fi + 3] &&
            state.rotationStyle === n[ii + 27] && state.stageHQ === this.hq &&
            e[0] === f[fi + 5] && e[1] === f[fi + 6] && e[2] === f[fi + 7] && e[3] === f[fi + 8] &&
            e[4] === f[fi + 9] && e[5] === f[fi + 10] && e[6] === f[fi + 11]) {
            state.visible = !!n[ii + 25];
            const x = f[fi], y = f[fi + 1];
            if (state.x !== x || state.y !== y) this._moveQuery(state, x, y);
            if (!state.sized) this._sizeOutline(state);
            return state;
        }
        this._targetState(v, ptr, state);
        state.costume = costume;
        if (!costume) return state;
        state.stageHQ = this.hq;
        this._prepareCostumeState(state, costume, 1, 1);
        state.nearestCPU = this.costumes.useNearest(costume, state.size, state.size, state.renderDirection, state.mask);
        state.snapped.copy(state.bounds).snapToInt();
        state.settled = false;
        this._sizeOutline(state);
        return state;
    }

    // Asking about a sprite sets how large its costume's outline is, even when the boxes do not meet.
    _sizeOutline (state) {
        const costume = state.costume;
        state.sized = costume.imageLoaded || costume.type === 'bitmap';
        if (costume.type !== 'bitmap') this.costumes.outlineScale(costume, state.size, state.size);
    }

    // Gets the outline ready for a question about pixels. As in scratch-render, only the sprites whose
    // boxes meet need one: it takes drawing the costume and reading it back.
    _readyOutline (state) {
        const costume = state.costume;
        // Once this scale has its own texture, only a larger one elsewhere can change the silhouette.
        if (!costume || (state.settled && state.silhouetteScale === costume.largestMIPScale)) return;
        state.silhouette = this.costumes.silhouetteFor(costume, state.size, state.size);
        state.silhouetteScale = costume.largestMIPScale;
        state.settled = costume.imageLoaded;
    }

    // For a question about one point: gets the outline ready, unless the point is outside the picture
    // whatever the outline is. The size of the outline is known before it is read.
    _pointInPicture (state, x, y, glimpse = false) {
        const costume = state.costume;
        if (costume.type !== 'bitmap' && !(state.settled && state.silhouetteScale === costume.largestMIPScale)) {
            const scale = costume.largestMIPScale;
            if (scale) {
                const width = Math.floor(costume.width * scale), height = Math.floor(costume.height * scale);
                const local = this._localPosition(state, x, y);
                const u = Math.floor(local[0] * (width - 1)), v = Math.floor(local[1] * (height - 1));
                // A linear test also looks one pixel further.
                if (u < -1 || v < -1 || u >= width || v >= height) return false;
                const seen = glimpse ? this.costumes.glimpse(costume, u, v) : null;
                if (seen !== null) return seen ? 2 : false;
            }
        }
        this._readyOutline(state);
        return true;
    }

    // The box of the sprite that asks what it touches. As in scratch-render, asking needs its costume in full
    // size: the outline of a sprite that is tiny now comes from that picture and still covers a point.
    _queryBounds (state) {
        const costume = state.costume;
        if (costume.type !== 'bitmap' && costume.largestMIPScale < 1) this.costumes.outlineScale(costume);
        const b = this._queryBox.copy(state.bounds);
        b.clamp(-this.stageWidth / 2, this.stageWidth / 2, -this.stageHeight / 2, this.stageHeight / 2);
        b.snapToInt();
        if (!b.width || !b.height) return null;
        return b;
    }

    // Fills in what planesMeet reads, unless an effect moves the points of the picture.
    _plainOutline (state, plane) {
        const {silhouette, affine} = state;
        if (!silhouette || (state.mask & (MOVING_EFFECTS | SCATTERING_EFFECTS))) return false;
        silhouette.unlazy();
        if (!silhouette._colorData) return false;
        affine.ensureInverse();
        plane.i0 = affine.i0; plane.i1 = affine.i1; plane.i4 = affine.i4; plane.i5 = affine.i5; plane.i12 = affine.i12; plane.i13 = affine.i13;
        plane.width = silhouette._width; plane.height = silhouette._height; plane.data = silhouette._colorData; plane.linear = !state.nearestCPU;
        plane.silhouette = silhouette; silhouette.asked++;
        return true;
    }

    touchingTargets (memory, targetPtr, otherPtrs) {
        const v = this._memoryViews(memory);
        const target = this._prepareQueryTarget(v, targetPtr);
        if (!target.visible || !target.costume) return false;
        const tb = this._queryBounds(target);
        if (!tb) return false;
        const candidates = [];
        for (const ptr of otherPtrs) {
            if (ptr === targetPtr || !v.i32[(ptr >>> 2) + 25]) continue;
            const c = this._prepareQueryTarget(v, ptr);
            if (!c.costume) continue;
            if (tb.intersects(c.snapped)) candidates.push({state: c, bounds: c.snapped});
        }
        if (!candidates.length) return false;
        this._readyOutline(target);
        for (const c of candidates) this._readyOutline(c.state);
        const plain = this._plainOutline(target, planeA);
        for (const {state, bounds} of candidates) {
            const left = Math.max(tb.left, bounds.left), right = Math.min(tb.right, bounds.right), bottom = Math.max(tb.bottom, bounds.bottom), top = Math.min(tb.top, bounds.top);
            if (plain && this._plainOutline(state, planeB)) {
                if (planesMeet(planeA, planeB, left, right, bottom, top)) return true;
                continue;
            }
            for (let y = bottom; y <= top; y++) {
                for (let x = left; x <= right; x++) if (this._touchingCostume(target, x, y) && this._touchingCostume(state, x, y)) return true;
            }
        }
        return false;
    }

    // The box around the visible part of a sprite, or null without a costume.
    touchBounds (memory, targetPtr) {
        const target = this._prepareQueryTarget(this._memoryViews(memory), targetPtr);
        if (!target.costume) return null;
        this._readyOutline(target);
        return tightBounds(target, target.silhouette, new Bounds());
    }

    touchingEdge (memory, targetPtr) {
        const b = this.touchBounds(memory, targetPtr);
        if (!b) return false;
        return b.left < -this.stageWidth / 2 || b.right > this.stageWidth / 2 ||
            b.top > this.stageHeight / 2 || b.bottom < -this.stageHeight / 2;
    }

    touchingPoint (memory, targetPtr, x, y) {
        const v = this._memoryViews(memory);
        const target = this._prepareQueryTarget(v, targetPtr);
        if (!target.costume) return false;
        return this._pointInPicture(target, x, y) && this._touchingCostume(target, x, y);
    }

    // Only the sprites from `lowest` up are looked at: -1 when the point is on none of them.
    // Most sprites are asked for one point only, so their outlines are not read for it.
    pick (memory, x, y, targetPtrs, lowest = 0) {
        const v = this._memoryViews(memory);
        for (let i = targetPtrs.length - 1; i >= lowest; i--) {
            const state = this._prepareQueryTarget(v, targetPtrs[i]);
            if (!state.visible || !state.costume || state.fx[6] === 0) continue;
            const inside = this._pointInPicture(state, x, y, true);
            if (inside === 2 || (inside && this._touchingCostume(state, x, y))) return i;
        }
        return -1;
    }

    // Asks for the color in the rt_look block; rt_saw answers when nothing has changed since.
    touchingColor (memory, cmdPtr, targetPtr, targetPtrs) {
        if (cmdPtr) this._consumePen(this._memoryViews(memory), cmdPtr);
        this._updatePenSilhouette();
        const scene = this._sceneFor(targetPtr, targetPtrs), v = this._memoryViews(memory), {u32} = v, look = this._look.at >>> 2;
        const wanted = u32[look + 7], maskKey = u32[look + 8];
        const maskRgb = maskKey === 0xffffffff ? null : unpackColor(maskKey);
        u32[look] = 0;
        const target = this._prepareQueryTarget(v, targetPtr);
        if (!target.costume) return false;
        const tb = this._queryBounds(target);
        if (!tb) return false;

        const {layers} = scene;
        // Topmost first, like scratch-render: sprites, then the pen layer just above the backdrop.
        if (!layers.length) {
            for (let i = targetPtrs.length - 1; i >= 0; i--) {
                if (i === 0) layers.push(null);
                const ptr = targetPtrs[i];
                if (ptr === targetPtr || !v.i32[(ptr >>> 2) + 25]) continue;
                const s = this._prepareQueryTarget(v, ptr);
                // Fully ghosted sprites, such as invisible buttons, do not change what is seen.
                if (s.costume && s.fx[6] !== 0) layers.push(s);
            }
        }
        this._readyOutline(target);
        const mask = target.mask & ~(1 << 6);
        if ((tb.width + 1) * (tb.height + 1) <= LOOK_COLORS) {
            const kept = this._see(target, tb, maskRgb, mask, scene, u32, look + 10);
            u32[look + 2] = maskKey;
            u32[look + 6] = kept;
            u32[look] = 1;
            let found = false;
            for (let i = 0; i < kept; i++) if (((u32[look + 10 + i] ^ wanted) & 0xf8f8f0) === 0) found = true;
            this._lookAhead(target, targetPtr, maskRgb, mask, scene);
            return found;
        }
        const filtered = this._findColor(target, tb, wanted, maskRgb, mask, scene);
        if (filtered !== null) return filtered;
        for (let y = tb.bottom; y <= tb.top; y++) {
            for (let x = tb.left; x <= tb.right; x++) {
                if (this._covers(target, x, y, maskRgb, mask) && ((this._colorBehind(scene, x, y) ^ wanted) & 0xf8f8f0) === 0) return true;
            }
        }
        return false;
    }

    // A color can only be seen where one of the pictures has it or is half transparent. Looks at those points alone, or gives
    // null when a picture does not allow it.
    _findColor (target, tb, wanted, maskRgb, mask, scene) {
        // White also shows where there is no picture.
        if (((0xffffff ^ wanted) & 0xf8f8f0) === 0 || !this._plainOutline(target, planeA)) return null;
        const {layers} = scene, {left, right, bottom, top} = tb, last = [left, right, bottom, top], straight = straighten(planeA, left, right, bottom, top), {silhouette} = target;
        for (const state of layers) {
            if (!state || !state.snapped.intersects(tb)) continue;
            // Everything under a sprite with an effect has to be looked at, so nothing is won if that is most of the box.
            if (state.mask) {
                const box = state.snapped, across = Math.min(right, box.right) - Math.max(left, box.left) + 1, up = Math.min(top, box.top) - Math.max(bottom, box.bottom) + 1;
                if (across * up * 2 > (right - left + 1) * (top - bottom + 1)) return null;
            }
            this._readyOutline(state);
            if (!this._plainOutline(state, planeB) || !(straight || (Math.abs(planeB.i4) < 1e-9 && Math.abs(planeB.i1) < 1e-9))) return null;
        }
        if (maskRgb) planeA.linear = false;
        const own = !straight ? null : maskRgb && !(mask & COLOR_EFFECTS) ? silhouette.colored(packColor(maskRgb), 0xfcfcfc) : silhouette.outline(planeA.linear);
        const test = (x, y) => (!maskRgb || this._covers(target, x, y, maskRgb, mask)) && ((this._colorBehind(scene, x, y) ^ wanted) & 0xf8f8f0) === 0;
        for (const state of layers) {
            let l = left, r = right, b = bottom, t = top;
            if (state) {
                const box = state.snapped;
                l = Math.max(l, box.left); r = Math.min(r, box.right); b = Math.max(b, box.bottom); t = Math.min(t, box.top);
                if (l > r || b > t) continue;
                this._plainOutline(state, planeB);
            } else {
                if (!this.penEmpty && this._findInPen(wanted, l, r, b, t, (x, y) => planeCovers(planeA, x, y) && test(x, y))) return true;
                continue;
            }
            // The columns and rows are those of the last box.
            if (straight && (l !== last[0] || r !== last[1] || b !== last[2] || t !== last[3])) straighten(planeA, l, r, b, t);
            last[0] = l; last[1] = r; last[2] = b; last[3] = t;
            const even = straighten(planeB, l, r, b, t);
            if (!even && !straight) return null;
            // A color effect changes what the picture looks like, and ghost lets others show through.
            const seen = !even ? null : state.mask ? planeB.silhouette.outline(false) : planeB.silhouette.colored(wanted, 0xf8f8f0);
            planeB.linear = false;
            if (straight ? outlinesMeet(planeA, own, planeB, seen, l, r, b, t, test) : outlinesMeet(planeB, seen, planeA, null, l, r, b, t, test)) return true;
        }
        return false;
    }

    // Asks `test` about the points where the pen layer has the color or is half transparent. That picture changes too often
    // for an outline. The places are those of _penScratchColor.
    _findInPen (wanted, left, right, bottom, top, test) {
        const {_width: width, _height: height, _colorData: data} = this.penSilhouette, columns = this._penColumns;
        for (let x = left; x <= right; x++) columns[x - left] = Math.max(0, Math.min(width - 1, Math.floor((0.5 + (x / (this.stageWidth / 2) / 2)) * (width - 1))));
        for (let y = bottom; y <= top; y++) {
            const row = Math.max(0, Math.min(height - 1, Math.floor((0.5 - (y / (this.stageHeight / 2) / 2)) * (height - 1)))) * width;
            for (let x = left; x <= right; x++) {
                const at = (row + columns[x - left]) * 4, alpha = data[at + 3];
                if (alpha === 0 || (alpha === 255 && ((((data[at] << 16) | (data[at + 1] << 8) | data[at + 2]) ^ wanted) & 0xf8f8f0) !== 0)) continue;
                if (test(x, y)) return true;
            }
        }
        return false;
    }

    _covers (target, x, y, maskRgb, mask) {
        return maskRgb ? maskMatches(this._sampleCostume(target, x, y, this._color, mask), maskRgb) : this._touchingCostume(target, x, y);
    }

    // The packed color of a point under the sprite that asks, worked out once for each scene.
    _colorBehind (scene, x, y) {
        const cell = ((y + scene.middleY) * scene.across) + x + scene.middleX;
        if (scene.ages[cell] === scene.age) return scene.colors[cell];
        const color = this._color, blend = this._blend, {layers} = scene;
        // Composite the layers topmost-first over the white background.
        color[0] = color[1] = color[2] = 0;
        let alpha = 1;
        for (let k = 0; k < layers.length; k++) {
            if (alpha === 0) break;
            const state = layers[k];
            if (state) {
                const b = state.snapped;
                if (x < b.left || x > b.right || y < b.bottom || y > b.top) continue;
                this._readyOutline(state);
                this._sampleCostume(state, x, y, blend);
            } else this._penScratchColor(x, y, blend);
            color[0] += blend[0] * alpha;
            color[1] += blend[1] * alpha;
            color[2] += blend[2] * alpha;
            alpha *= 1 - (blend[3] / 255);
        }
        color[0] += 255 * alpha;
        color[1] += 255 * alpha;
        color[2] += 255 * alpha;
        scene.ages[cell] = scene.age;
        return scene.colors[cell] = packColor(color);
    }

    // Writes the colors under a small sprite and gives their number.
    _see (target, tb, maskRgb, mask, scene, u32, at) {
        const {left, right, bottom, top} = tb, {affine: a, silhouette} = target;
        let kept = 0;
        if (maskRgb || !target.nearestCPU || (target.mask & (MOVING_EFFECTS | SCATTERING_EFFECTS)) || !silhouette) {
            for (let y = bottom; y <= top; y++) {
                for (let x = left; x <= right; x++) if (this._covers(target, x, y, maskRgb, mask)) u32[at + kept++] = this._colorBehind(scene, x, y);
            }
            return kept;
        }
        // The same as _touchingCostume for a plain picture.
        silhouette.unlazy();
        a.ensureInverse();
        const {_width: width, _height: height, _colorData: data} = silhouette, {i0, i1, i4, i5, i12, i13} = a;
        if (!data) return 0;
        for (let y = bottom; y <= top; y++) {
            for (let x = left; x <= right; x++) {
                const lx = Math.fround(0.5 - ((i0 * x) + (i4 * y) + i12)), ly = Math.fround((i1 * x) + (i5 * y) + i13 + 0.5);
                const column = Math.abs(lx) < 1e-6 ? 0 : Math.floor(lx * (width - 1)), row = Math.abs(ly) < 1e-6 ? 0 : Math.floor(ly * (height - 1));
                if (column >= 0 && column < width && row >= 0 && row < height && data[(((row * width) + column) * 4) + 3] > 0) u32[at + kept++] = this._colorBehind(scene, x, y);
            }
        }
        return kept;
    }

    // Projects that read a picture move a small sprite by the same step again and again and ask for a color each time.
    // After two such steps in a scene that stays as it is, the colors at the next places are put where rt_saw finds them.
    // A sprite that goes elsewhere makes it ask here again.
    _lookAhead (target, targetPtr, maskRgb, mask, scene) {
        const {rt, _ahead: ahead} = this, look = this._look.at >>> 2;
        let {u32, f64} = this._memoryViews(rt.memory);
        const ready = u32[look + 75], used = u32[look + 76], {x, y} = target;
        u32[look + 75] = u32[look + 76] = 0;
        if (ahead.target !== targetPtr) {
            Object.assign(ahead, {target: targetPtr, x, y, dx: 0, dy: 0, usualX: 0, usualY: 0, size: 4, misses: 0, rest: 0});
            return;
        }
        if (used) {
            const last = (ahead.at + ((used - 1) * PLACE_BYTES)) >>> 3;
            ahead.x = f64[last]; ahead.y = f64[last + 1];
            ahead.usualX = ahead.dx; ahead.usualY = ahead.dy;
            ahead.size = used === ready ? Math.min(MOST_PLACES, ahead.size * 2) : Math.max(4, used);
            ahead.misses = 0;
        } else if (ready) ahead.rest = 4 << Math.min(8, ahead.misses++);
        const dx = x - ahead.x, dy = y - ahead.y;
        if (dx === 0 && dy === 0) return;
        const usual = (dx === ahead.dx && dy === ahead.dy) || (dx === ahead.usualX && dy === ahead.usualY);
        ahead.x = x; ahead.y = y; ahead.dx = dx; ahead.dy = dy;
        if (!scene.same || !usual || (ahead.rest && ahead.rest--)) return;
        if (!ahead.at) {
            ahead.at = rt.rt_alloc(MOST_PLACES * PLACE_BYTES) >>> 0;
            ({u32, f64} = this._memoryViews(rt.memory));
            u32[look + 74] = ahead.at;
        }
        let k = 0;
        for (let at = ahead.at, nextX = x, nextY = y; k < ahead.size; k++, at += PLACE_BYTES) {
            nextX += dx; nextY += dy;
            this._moveQuery(target, nextX, nextY);
            const tb = this._queryBounds(target);
            if (!tb || (tb.width + 1) * (tb.height + 1) > LOOK_COLORS) break;
            f64[at >>> 3] = nextX; f64[(at >>> 3) + 1] = nextY;
            u32[(at >>> 2) + 4] = this._see(target, tb, maskRgb, mask, scene, u32, (at >>> 2) + 6);
        }
        u32[look + 75] = k;
    }

    _moveQuery (state, x, y) {
        state.x = x; state.y = y;
        moveDrawableAffine(state.affine, x, y, this.hq);
        aabbFromAffine(state.affine, state.bounds);
        state.snapped.copy(state.bounds).snapToInt();
    }

    // The rt_look block of rt.blood, where the runtime finds what the last question saw.
    bindRuntime (rt) {
        this._releaseRuntime();
        this.rt = rt;
        this._cmdAddr = rt.rt_cmd() >>> 0;
        this._sprites = {at: 0, room: 0, records: 0, seen: 0, list: 0, pointers: null};
        this._look = {at: rt.rt_look() >>> 0, list: 0, words: 0, room: 0, pointers: null};
        this._ahead = {at: 0, target: 0};
        this._penPackPtr = this._penPackCap = 0;
        this._penSettled = false;
        this._penDeferred = null;
        this._penDirectStreak = 0;
        this._penOverlayDeferred = null;
        this._penOverlayStreak = 0;
        this._penMixedDeferred = null;
        this._penMixedStreak = 0;
        this._batch = new Batch(this, rt);
    }

    // What the last frame looked like.
    _forgetSeen () { if (this.rt && this._sprites && this._sprites.at) this._memoryViews(this.rt.memory).i32[this._sprites.seen >>> 2] = -1; }

    // Things the runtime cannot see have changed: the pen layer, a costume's outline.
    forgetLook () { if (this.rt) this._memoryViews(this.rt.memory).u32[this._look.at >>> 2] = 0; }

    // The colors behind one sprite, kept for as long as nothing else on the stage changes.
    _sceneFor (targetPtr, targetPtrs) {
        const scene = this._scene, look = this._look, {costumes, rt} = this;
        let same = scene.target === targetPtr && scene.costumes === costumes &&
            scene.outlines === costumes.outlines && scene.penReads === this.penReads && scene.hq === this.hq;
        if (look.pointers !== targetPtrs) {
            same = false;
            const count = targetPtrs.length;
            if (count > look.room) {
                if (look.room) { rt.rt_free(look.list); rt.rt_free(look.words); }
                look.room = count * 2;
                look.list = rt.rt_alloc(look.room * 4) >>> 0;
                look.words = rt.rt_alloc((look.room + 1) * LOOK_BYTES) >>> 0;
            }
            const {u32} = this._memoryViews(rt.memory);
            u32.set(targetPtrs, look.list >>> 2);
            u32[(look.at >>> 2) + 3] = count;
            u32[(look.at >>> 2) + 4] = look.list;
            u32[(look.at >>> 2) + 5] = look.words;
            look.pointers = targetPtrs;
        }
        same = same && rt.rt_look_others(targetPtr) === 1;
        rt.rt_look_keep(targetPtr, same ? 0 : 1);
        scene.same = same;
        if (same) return scene;
        scene.layers.length = 0;
        const middleX = Math.ceil(this.stageWidth / 2) + 1, middleY = Math.ceil(this.stageHeight / 2) + 1, cells = ((middleX * 2) + 1) * ((middleY * 2) + 1);
        if (scene.ages.length !== cells) {
            scene.ages = new Uint32Array(cells);
            scene.colors = new Uint32Array(cells);
        }
        Object.assign(scene, {target: targetPtr, costumes, outlines: costumes.outlines, penReads: this.penReads, hq: this.hq, across: (middleX * 2) + 1, middleX, middleY});
        if (++scene.age === 0x100000000) {
            scene.ages.fill(0);
            scene.age = 1;
        }
        return scene;
    }

    _penScratchColor (x, y, dst) {
        // Pen skin occupies the full stage. Its texture coordinate orientation follows the same
        // drawable transform as every other skin; high-quality pen only increases texel density.
        const lx = x / (this.stageWidth / 2);
        const ly = y / (this.stageHeight / 2);
        const u = 0.5 + (lx / 2);
        const v = 0.5 - (ly / 2);
        this._position[0] = u; this._position[1] = v;
        this.penSilhouette.colorAtNearest(this._position, dst);
        return dst;
    }

    stats () {
        return {
            drawCalls: this.drawStats.drawCalls,
            stamps: this.drawStats.stamps,
            lines: this.drawStats.lines,
            totalDrawCalls: this.drawStats.totalDrawCalls,
            totalStamps: this.drawStats.totalStamps,
            totalLines: this.drawStats.totalLines
        };
    }

    // Drops every reference to objects made in the context and every cached piece of GL state. The
    // objects are invalid once the context is lost, and after a restore the old ones must never be
    // used again; what is rebuilt does so with the caches as they are on a fresh renderer.
    _forgetGL () {
        this.quadBuffer = this.spriteVAO = this.instanceBuffer = null;
        this.instanceVAOs = [];
        this.solidProgram = this.solidPlaceLoc = this.solidVAO = this.solidBuffer = null;
        this.lineProgram = this.lineUniforms = this.lineBlockProgram = this.lineBlockUniforms = null;
        this.lineVAO = this.linePositionBuffer = this.lineDataBuffer = null;
        this._emptyVAO = this.nearestSampler = this.linearSampler = this._dummyTex = null;
        this._depthAttachment = null;
        this.unitFilter.fill(null);
        this._spareSampler = null;
        this.pointedAt = -1;
        this._programs.clear();
        this._quadUniforms.clear();
        if (this._batch) this._batch.forgetGL();
        this.instancePrograms = [];
        this.texelBits = 0;
        this._askTexelBits = null;
        this.parallelCompile = null;
        this._glProgram = null;
        this._glFramebuffer = null;
        this._glVAO = null;
        this._glViewportW = -1;
        this._glViewportH = -1;
        this._glActiveTexture = 0;
        this._clearR = this._clearG = this._clearB = this._clearA = NaN;
        this._solidPx = this._solidPy = this._solidOx = this._solidOy = NaN;
        this._calm = null;
        this._clearQuery = null;
        this._dropSparseCoverQueue();
        this._coverLook = null;
        this.penTexture = this.penFramebuffer = this.penDepth = null;
        this.fences.length = 0;
        this.drew = false;
        this.penSilDirty = this.penEmpty = true;
        this.penLost = true;
        this._penSettled = false;
        this._penDeferred = null;
        this._penDirectStreak = 0;
        this._penOverlayDeferred = null;
        this._penOverlayStreak = 0;
        this._discardPenMixed();
        this.penWaiting = false;
        this._forgetSeen();
        this._queryStates.clear();
        this._scene.layers.length = 0;
        this._scene.same = false;
        this._scene.target = 0;
        this._scene.costumes = null;
        this._scene.ages = new Uint32Array(0);
        this._scene.colors = new Uint32Array(0);
        this.stale = true;
    }

    // The context is gone: every object made in it is invalid, and the ones still referenced here
    // (queries and fences in flight, a costume's solid check) would outlive it. Let them go. From now
    // until the restore nothing is drawn and no GL call is made; the scripts run on.
    _contextLost () {
        if (this._disposed || this._lost) return;
        const gl = this.gl;
        this._lost = true;
        this._dropQueries();
        for (const fence of this.fences) if (fence) gl.deleteSync(fence);
        this.fences.length = 0;
        this._forgetGL();
        this.costumes.forgetGL();
        this.bubbles.forgetGL();
        if (this.video) this.video.forgetGL();
    }

    // Everything is made again: programs, samplers, buffers, vertex arrays, the texel answer, the pen
    // layer (its old pixels are gone; it starts cleared), and the costume and bubble textures from the
    // pictures kept in memory. The next frame draws in full.
    _contextRestored () {
        if (this._disposed || !this._lost) return;
        this._forgetGL();
        this.costumes.forgetGL();
        this.bubbles.forgetGL();
        if (this.video) this.video.forgetGL();
        this._lost = false;
        this._coverGPUOff = false;
        this._initGL();
        this._createPenLayer(Math.round(this.stageWidth * this.penQuality), Math.round(this.stageHeight * this.penQuality));
        this.penLost = true;
        this.stale = true;
        this.costumes.restore();
        this.bubbles.restore();
        if (this.video) this.video.restore();
        this._warmPrograms();
    }

    _dropQueries () {
        const gl = this.gl;
        if (this._coverLook && this._coverLook.sync) {
            gl.deleteSync(this._coverLook.sync);
            this._coverLook.sync = null;
        }
        if (this._calm && this._calm.query) {
            gl.deleteQuery(this._calm.query);
            this._calm.query = null;
            this._calm.busy = this._calm.armed = false;
        }
        this.costumes.dropQueries();
    }

    dispose () {
        if (this._disposed) return;
        this._disposed = true;
        const gl = this.gl;
        if (typeof this.canvas.removeEventListener === 'function') {
            this.canvas.removeEventListener('webglcontextlost', this._onContextLost);
            this.canvas.removeEventListener('webglcontextrestored', this._onContextRestored);
        }
        if (this.video) this.video.dispose();
        this._releaseRuntime();
        this.costumes.dispose();
        this.bubbles.dispose();
        resetDocumentFonts(null);
        for (const fence of this.fences) if (fence) gl.deleteSync(fence);
        this.fences.length = 0;
        for (const program of this._programs.values()) gl.deleteProgram(program);
        this._programs.clear();
        this._quadUniforms.clear();
        if (this.solidProgram) { gl.deleteProgram(this.solidProgram); this.solidProgram = null; }
        if (this.lineProgram) { gl.deleteProgram(this.lineProgram); this.lineProgram = null; }
        if (this.lineBlockProgram) { gl.deleteProgram(this.lineBlockProgram); this.lineBlockProgram = null; this.lineBlockUniforms = null; }
        if (this._calm) {
            if (this._calm.tex) gl.deleteTexture(this._calm.tex);
            if (this._calm.query) gl.deleteQuery(this._calm.query);
            this._calm = null;
        }
        if (this._clearQuery) {
            gl.deleteProgram(this._clearQuery.program);
            this._clearQuery = null;
        }
        this._dropSparseCoverQueue();
        if (this._coverLook) {
            const look = this._coverLook;
            if (look.sync) gl.deleteSync(look.sync);
            gl.deleteProgram(look.program);
            gl.deleteFramebuffer(look.fb);
            gl.deleteRenderbuffer(look.rb);
            gl.deleteBuffer(look.buffer);
            this._coverLook = null;
        }
        if (this._diffProgram) { gl.deleteProgram(this._diffProgram); this._diffProgram = null; }
        if (this._queryFB) { gl.deleteFramebuffer(this._queryFB); this._queryFB = null; }
        if (this._queryRB) { gl.deleteRenderbuffer(this._queryRB); this._queryRB = null; }
        for (const entry of this.instancePrograms) if (entry && entry.program) gl.deleteProgram(entry.program);
        this.instancePrograms = [];
        if (this._dummyTex) { gl.deleteTexture(this._dummyTex); this._dummyTex = null; }
        if (this.nearestSampler) { gl.deleteSampler(this.nearestSampler); this.nearestSampler = null; }
        if (this.linearSampler) { gl.deleteSampler(this.linearSampler); this.linearSampler = null; }
        if (this.penDepth) { gl.deleteRenderbuffer(this.penDepth); this.penDepth = null; }
        if (this.penTexture) { gl.deleteTexture(this.penTexture); this.penTexture = null; }
        if (this.penFramebuffer) { gl.deleteFramebuffer(this.penFramebuffer); this.penFramebuffer = null; }
        if (this.quadBuffer) { gl.deleteBuffer(this.quadBuffer); this.quadBuffer = null; }
        if (this.instanceBuffer) { gl.deleteBuffer(this.instanceBuffer); this.instanceBuffer = null; }
        if (this.solidBuffer) { gl.deleteBuffer(this.solidBuffer); this.solidBuffer = null; }
        if (this.linePositionBuffer) { gl.deleteBuffer(this.linePositionBuffer); this.linePositionBuffer = null; }
        if (this.lineDataBuffer) { gl.deleteBuffer(this.lineDataBuffer); this.lineDataBuffer = null; }
        if (this.spriteVAO) { gl.deleteVertexArray(this.spriteVAO); this.spriteVAO = null; }
        if (this.solidVAO) { gl.deleteVertexArray(this.solidVAO); this.solidVAO = null; }
        for (const vao of this.instanceVAOs) if (vao) gl.deleteVertexArray(vao);
        this.instanceVAOs = [];
        if (this.lineVAO) { gl.deleteVertexArray(this.lineVAO); this.lineVAO = null; }
        if (this._emptyVAO) { gl.deleteVertexArray(this._emptyVAO); this._emptyVAO = null; }
    }
}

export const createRenderer = (canvas, options) => new Renderer(canvas, options);
export default createRenderer;
