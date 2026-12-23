// SPDX-License-Identifier: GPL-3.0-only
// The seven built-in SVGSkin fonts as data URIs. Loaded on demand by
// ./render-fonts.js; the same woff2 files that the engine uses, inlined as
// base64 by webpack (`?inline`) so inlineSvgFonts() can embed them in SVG
// markup that is rasterized through an image element.
import getRenderFonts from './render-fonts.js';
import sansSerif from '../engine/web/render/fonts/sans-serif.woff2?inline';
import serif from '../engine/web/render/fonts/serif.woff2?inline';
import handwriting from '../engine/web/render/fonts/handwriting.woff2?inline';
import marker from '../engine/web/render/fonts/marker.woff2?inline';
import curly from '../engine/web/render/fonts/curly.woff2?inline';
import pixel from '../engine/web/render/fonts/pixel.woff2?inline';
import scratch from '../engine/web/render/fonts/scratch.woff2?inline';

export default getRenderFonts.buildCss({
    'Sans Serif': sansSerif,
    Serif: serif,
    Handwriting: handwriting,
    Marker: marker,
    Curly: curly,
    Pixel: pixel,
    Scratch: scratch,
});
