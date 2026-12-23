// SPDX-License-Identifier: GPL-3.0-only
import rt from '../../engine/dist/rt.wasm';
import bwc from '../../engine/dist/bwc.wasm';
import music from '../../engine/web/host/music.pack';
import sansSerif from '../../engine/web/render/fonts/sans-serif.woff2';
import serif from '../../engine/web/render/fonts/serif.woff2';
import handwriting from '../../engine/web/render/fonts/handwriting.woff2';
import marker from '../../engine/web/render/fonts/marker.woff2';
import curly from '../../engine/web/render/fonts/curly.woff2';
import pixel from '../../engine/web/render/fonts/pixel.woff2';
import scratch from '../../engine/web/render/fonts/scratch.woff2';

Object.assign(globalThis, {
    BW_RT: rt,
    BW_BWC: bwc,
    BW_MUSIC: music,
    BW_FONTS: {
        'Sans Serif': sansSerif, Serif: serif, Handwriting: handwriting, Marker: marker,
        Curly: curly, Pixel: pixel, Scratch: scratch,
    },
});
