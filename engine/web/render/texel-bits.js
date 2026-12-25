// Where a pixel lies on the border between two texels, the GPU turns the coordinate into a whole number of
// 1/2^bits of the texture before it multiplies by the texture's size, and drops what is left over. In TurboWarp
// every picture has a texture of its own; here many share one, so the shader picks the texel itself. To pick the
// same one it has to round the same way, and how many bits there are differs from GPU to GPU (SwiftShader 16,
// NVIDIA's Turing 21). This asks the GPU, with coordinates a few units in the last place around such borders.
const FIRST = 16, LAST = 24, WIDTH = 331, HEIGHT = 187, STEPS = 22;

// GLSL for the texel (counted within the picture) that a texture of `size` texels shows at `at`, from 2^bits as a
// float and bits - 8. Declares `texel`.
export const pickTexel = (scale, shift) => `highp uvec2 fixedAt = uvec2(clamp(at, 0.0, 1.0) * ${scale});
        highp uvec2 texel = ((fixedAt >> 8) * size + (((fixedAt & 255u) * size) >> 8)) >> ${shift};`;

const VERT = `#version 300 es
void main() { gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0, 0.0, 1.0); }`;
const FRAG = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D u_picture;
out vec4 color;
void main() {
    ivec2 p = ivec2(gl_FragCoord.xy);
    uvec2 size = uvec2(${WIDTH}, ${HEIGHT});
    int off = ((1 << (p.y >> 1)) >> 1) * ((p.y & 1) == 0 ? 1 : -1);
    vec2 at = intBitsToFloat(floatBitsToInt(vec2(float(p.x + 1)) / vec2(size)) + off);
    vec4 shown = floor(texture(u_picture, at) * 255.0 + 0.5);
    uvec2 want = uvec2(shown.x + shown.z * 256.0, shown.y);
    ivec2 wrong = ivec2(0);
    for (int i = 0; i < ${LAST - FIRST + 1}; i++) {
        ${pickTexel(`float(1 << (i + ${FIRST}))`, `(i + ${FIRST - 8})`)}
        if (texel != want) wrong[i >> 3] |= 1 << (i & 7);
    }
    color = vec4(vec2(wrong) / 255.0, 0.0, 1.0);
}`;

// Asks at once; the function it returns waits for the answer.
export const texelBits = gl => {
    const columns = HEIGHT - 1, program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    const picture = new Uint8Array(WIDTH * HEIGHT * 4);
    for (let y = 0, i = 0; y < HEIGHT; y++) for (let x = 0; x < WIDTH; x++, i += 4) picture.set([x & 255, y, x >> 8, 255], i);
    const texture = (width, height, data) => {
        const made = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, made);
        for (const name of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, name, gl.NEAREST);
        for (const name of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, name, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
        return made;
    };
    const target = texture(columns, STEPS, null), framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
    const source = texture(WIDTH, HEIGHT, picture);
    gl.viewport(0, 0, columns, STEPS);
    gl.useProgram(program);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return () => {
        const found = new Uint8Array(columns * STEPS * 4), wrong = new Array(LAST - FIRST + 1).fill(0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.readPixels(0, 0, columns, STEPS, gl.RGBA, gl.UNSIGNED_BYTE, found);
        for (let i = 0; i < found.length; i += 4) for (let k = 0; k < wrong.length; k++) wrong[k] += (found[i + (k >> 3)] >> (k & 7)) & 1;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteFramebuffer(framebuffer);
        gl.deleteTexture(target);
        gl.deleteTexture(source);
        gl.deleteProgram(program);
        const least = Math.min(...wrong);
        return {bits: FIRST + wrong.indexOf(least), wrong};
    };
};
