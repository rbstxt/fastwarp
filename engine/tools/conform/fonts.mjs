// Custom fonts in SVG costumes, photographed in TurboWarp and in BloodWarp.
// usage: node tools/conform/fonts.mjs
import assert from 'node:assert/strict';
import { serve } from '../ref/server.mjs';
import { launch, openProject } from './common.mjs';
import { compareImages } from './images.mjs';
import { encodePng, pngFromDataURL } from './png.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';

const id = '../tests/visual/custom_font';
const server = await serve();
const browser = await launch();

async function capture(engine) {
  const { page, errors } = await openProject(browser, server, engine, id, { virtual: true, seed: 1 });
  try {
    await page.evaluate(() => ref.flag());
    await page.evaluate(() => ref.step(2, { gpu: true, budget: 10000 }));
    let shot = '', local = null;
    for (let tries = 0; tries < 20; tries++) {
      shot = await page.evaluate(() => ref.shot());
      local = regions(pngFromDataURL(shot));
      if (local.middle.aInk > 50 && local.middle.bInk > 50 && local.priority.aInk > 50 && local.priority.bInk > 50) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return { shot, local, errors: [...errors, ...await page.evaluate(() => ref.errors ?? [])] };
  } finally {
    await page.close().catch(() => {});
  }
}

// Every costume puts the same two lines in a 220x96 box whose stage position is exact.
// In the middle row, the left box uses FontTest Pixel and the right box a font whose asset is absent.
// Above them, a custom font deliberately named Pixel sits next to Scratch's built-in Pixel.
const W = 220, H = 96, LEFT = 10, RIGHT = 250, MIDDLE = 132, TOP = 12;
function regions(png) {
  assert.equal(png.width, 480);
  assert.equal(png.height, 360);
  const at = (x, y) => (y * png.width + x) * 4;
  const inkAt = i => png.data[i] < 128 && png.data[i + 1] < 128 && png.data[i + 2] < 128;
  const compare = (ax, ay, bx, by) => {
    let different = 0, aInk = 0, bInk = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const a = at(ax + x, ay + y), b = at(bx + x, by + y);
      if (Math.max(...[0, 1, 2, 3].map(c => Math.abs(png.data[a + c] - png.data[b + c]))) > 8) different++;
      if (inkAt(a)) aInk++;
      if (inkAt(b)) bInk++;
    }
    return { different, aInk, bInk };
  };
  return {
    middle: compare(LEFT, MIDDLE, RIGHT, MIDDLE),
    // If the custom font named Pixel is not used, its box is the same serif fallback as the missing font.
    customPixel: compare(LEFT, TOP, RIGHT, MIDDLE),
    priority: compare(LEFT, TOP, RIGHT, TOP)
  };
}

try {
  const tw = await capture('tw'), bw = await capture('bw');
  assert.deepEqual(tw.errors, []);
  assert.deepEqual(bw.errors, []);
  for (const [name, result] of [['tw', tw], ['bw', bw]]) {
    const local = result.local;
    // If the valid font is not really used, both boxes are the same fallback drawing.
    assert.ok(local.middle.aInk > 50, `${name}: valid font text is missing (${JSON.stringify(local)})`);
    assert.ok(local.middle.bInk > 50, `${name}: fallback text is missing (${JSON.stringify(local)})`);
    assert.ok(local.middle.different > 100, `${name}: custom and fallback text look alike (${JSON.stringify(local)})`);
    assert.ok(local.customPixel.different > 100, `${name}: the custom font named Pixel fell back too (${JSON.stringify(local)})`);
    assert.ok(local.priority.different > 100, `${name}: built-in and custom Pixel text look alike (${JSON.stringify(local)})`);
  }
  const comparison = compareImages(tw.shot, bw.shot);
  assert.ok(!comparison.error, comparison.error);
  mkdirSync('out/fonts', { recursive: true });
  const twPng = pngFromDataURL(tw.shot), bwPng = pngFromDataURL(bw.shot);
  writeFileSync('out/fonts/tw.png', encodePng(twPng));
  writeFileSync('out/fonts/bw.png', encodePng(bwPng));
  if (comparison.diff) writeFileSync('out/fonts/diff.png', encodePng(comparison.diff));
  const cross = (x, y) => {
    let over = 0, total = 0;
    for (let yy = 0; yy < H; yy++) for (let xx = 0; xx < W; xx++) {
      const at = ((y + yy) * twPng.width + x + xx) * 4;
      let pd = 0;
      for (let c = 0; c < 4; c++) {
        const d = Math.abs(twPng.data[at + c] - bwPng.data[at + c]);
        pd = Math.max(pd, d);
        total += d;
      }
      if (pd > 8) over++;
    }
    return { shareOver8: +(over / (W * H)).toFixed(5), mean: +(total / (W * H * 4)).toFixed(3) };
  };
  console.log('font boxes', JSON.stringify({
    valid: cross(LEFT, MIDDLE), missing: cross(RIGHT, MIDDLE),
    customPixel: cross(LEFT, TOP), builtInPixel: cross(RIGHT, TOP)
  }));
  assert.ok(comparison.shareOver8 <= 0.01, `shareOver8 ${comparison.shareOver8}, apart ${comparison.shareApart}, mean ${comparison.meanDiff}`);
  console.log(`fonts ok - shareOver8 ${comparison.shareOver8}, apart ${comparison.shareApart}, mean ${comparison.meanDiff}`);
} finally {
  await browser.close();
  server.close();
}
