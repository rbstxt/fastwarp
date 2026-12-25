// Fast SVG text preparation accepts only drawings whose normalization is a change of spelling.
import assert from 'node:assert/strict';
import {simpleNormalizedSvg} from '../web/render/svg/simple-svg.js';

const svg = (body, attrs = 'width="20" height="10" viewBox="0 0 20 10"') =>
    `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${body}</svg>`;

{
    const text = svg('<path d="M1 2L3 4" fill="#abc"/>');
    const simple = simpleNormalizedSvg(text);
    assert.equal(simple.text, text);
    assert.deepEqual(simple.viewBox, {x: 0, y: 0, width: 20, height: 10});
}

{
    const simple = simpleNormalizedSvg(svg('<image x="1" width="2" height="3" href="data:image/png;base64,AAAA"/>'));
    assert.ok(simple.text.includes('<image style="image-rendering: optimizespeed; image-rendering: pixelated;" x="1"'));
}

{
    const simple = simpleNormalizedSvg(svg('<image style="opacity: .5" width="2" height="3" href="data:image/png;base64,AAAA"/>'));
    assert.ok(simple.text.includes('style="image-rendering: optimizespeed; image-rendering: pixelated; opacity: .5"'));
}

{
    const text = svg('<g data-note="<image width=&quot;3&quot;>"><!-- <image width="3"> --><path d="M1 1L2 2"/></g>');
    assert.equal(simpleNormalizedSvg(text).text, text);
}

{
    const text = svg('<image width="2" height="3" data-note=">" href="data:image/png;base64,AAAA"/>');
    assert.equal((simpleNormalizedSvg(text).text.match(/image-rendering/g) || []).length, 2);
}

assert.equal(simpleNormalizedSvg(svg('<g transform="translate(1 0)"><path d="M1 2L3 4"/></g>')), null);
assert.equal(simpleNormalizedSvg(svg('<text font-family="Sans Serif">x</text>')), null);
assert.equal(simpleNormalizedSvg('<!DOCTYPE svg [<!ENTITY x "y">]>' + svg('<path d="M1 2L3 4"/>')), null);
assert.equal(simpleNormalizedSvg(svg('<path d="M1 2L3 4" stroke="#000"/>')), null);
assert.equal(simpleNormalizedSvg(svg('<path d="M1 2L3 4" style="stroke:none"/>')), null);
assert.equal(simpleNormalizedSvg(svg('<image href="https://example.invalid/x.png"/>')), null);
assert.equal(simpleNormalizedSvg(svg('<script>alert(1)</script>')), null);
assert.equal(simpleNormalizedSvg(svg('<use href="#x"/>')), null);
assert.equal(simpleNormalizedSvg(svg('<path d="M1 2L3 4"/>', 'width="20" viewBox="0 0 20 10"')), null);
assert.equal(simpleNormalizedSvg('<svg width="20" height="10" viewBox="0 0 20 10"><path d="M1 2L3 4"/></svg>'), null);

console.log('simple SVG fast path PASS');
