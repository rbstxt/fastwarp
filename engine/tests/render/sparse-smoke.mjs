import {launch} from '../../tools/conform/common.mjs';
import {serve} from '../../tools/ref/server.mjs';
const server = await serve(), browser = await launch();
try {
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port + '/tests/render/index.html');
    for (const offset of [0, 1]) await page.evaluate(async offset => {
        const {createRenderer} = await import('/web/render/index.js');
        const r = createRenderer(document.createElement('canvas'), {width: 480, height: 360, hq: false});
        const gl = r.gl, texture = gl.createTexture(), pixels = new Uint8Array(64 * 64 * 4);
        pixels[((16 + offset) * 64 + 48 + offset) * 4 + 3] = 255;
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 64, 64, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        const c = {type: 'bitmap', pixelWidth: 64, pixelHeight: 64};
        r._batch = {cover () {}};
        r._askSparseCover(c, {texture, width: 64, height: 64, textureWidth: 64, textureHeight: 64, u: 0, v: 0, uw: 1, vh: 1});
        r._pollSparseCovers();
        gl.flush();
        for (let i = 0; i < 100 && !c.cover; i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
            r._pollSparseCovers();
        }
        if (!c.cover?.filled[4 * 16 + 12] || (offset && c.cover.filled.reduce((a, b) => a + b) !== 1) || gl.getError()) throw Error(JSON.stringify(c.cover?.box));
    }, offset);
} finally {
    await browser.close();
    server.close();
}
