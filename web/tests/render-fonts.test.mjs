// SPDX-License-Identifier: GPL-3.0-only
//
// The built-in SVGSkin fonts (scratch-render-fonts) are a 556 KB base64
// payload. They must stay in the lazy render-fonts chunk, be requested only
// once an SVG actually carries a font-family attribute, and still serialize to
// the exact @font-face CSS strings the upstream package returned.
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {test} from 'node:test';

const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const require = createRequire(import.meta.url);
const getRenderFonts = require('../render-fonts.js');

test('getFonts() stays empty until the lazy chunk is loaded', () => {
    assert.equal(getRenderFonts.loaded(), false);
    assert.deepEqual(getRenderFonts(), {});
});

test('only SVGs with a font-family attribute request the font chunk', () => {
    assert.equal(getRenderFonts.needsFonts('<svg><path d="M0 0"/></svg>'), false);
    assert.equal(getRenderFonts.needsFonts('<svg><text>hi</text></svg>'), false);
    assert.equal(getRenderFonts.needsFonts(undefined), false);
    assert.equal(getRenderFonts.needsFonts('<svg><text font-family="Sans Serif">hi</text></svg>'), true);
    assert.equal(getRenderFonts.needsFonts("<svg><text font-family='Griffy'>hi</text></svg>"), true);
    assert.equal(getRenderFonts.needsFonts('<svg><text font-family = "Serif">hi</text></svg>'), true);
});

test('the built CSS matches scratch-render-fonts @font-face rules', () => {
    const built = getRenderFonts.buildCss({
        'Sans Serif': 'data:font/woff2;base64,AAAA',
        Curly: 'data:font/woff2;base64,BBBB',
    });
    assert.deepEqual(built, {
        'Sans Serif': '@font-face {font-family: "Sans Serif";src: url("data:font/woff2;base64,AAAA");}',
        Curly: '@font-face {font-family: "Curly";src: url("data:font/woff2;base64,BBBB");}',
    });
});

test('the lazy data module carries the seven built-in fonts inline', () => {
    const source = read('render-fonts-data.js');
    const expected = [
        ['Sans Serif', 'sans-serif'], ['Serif', 'serif'], ['Handwriting', 'handwriting'],
        ['Marker', 'marker'], ['Curly', 'curly'], ['Pixel', 'pixel'], ['Scratch', 'scratch'],
    ];
    for (const [name, file] of expected) {
        assert.match(source, new RegExp(`'?${name}'?:`), `${name} must be in the font map`);
        assert.ok(source.includes(`fonts/${file}.woff2?inline`), `${file}.woff2 must be imported with ?inline`);
        assert.ok(existsSync(new URL(`../../engine/web/render/fonts/${file}.woff2`, import.meta.url)), `${file}.woff2 exists`);
    }
    // No other web source may pull the eager upstream package back into main.
    for (const file of ['main.js', 'host.js', 'fast-svg-skin.js']) {
        assert.doesNotMatch(read(file), /from ['"]scratch-render-fonts['"]/, `${file} must not import scratch-render-fonts directly`);
    }
});

test('webpack replaces the upstream font package and emits the inline woff2 rules', () => {
    const config = read('webpack.config.cjs');
    assert.match(config, /'scratch-render-fonts\$': path\.join\(__dirname, 'render-fonts\.js'\)/);
    assert.match(config, /resourceQuery: \/inline\//);
    assert.match(config, /resourceQuery: \{not: \[\/inline\/\]\}/);
});

test('fast-svg-skin waits for the font chunk before serializing a text SVG', () => {
    const source = read('fast-svg-skin.js');
    assert.match(source, /if \(!getRenderFonts\.loaded\(\) && getRenderFonts\.needsFonts\(svgData\)\)/);
    assert.match(source, /getRenderFonts\.load\(\)\.then\(resume, resume\)/);
});
