// SPDX-License-Identifier: GPL-3.0-only
import rt from './engine/dist/rt.wasm';
import bwc from './engine/dist/bwc.wasm';
import music from './engine/host/music.pack';
import sansSerif from './engine/render/fonts/sans-serif.woff2';
import serif from './engine/render/fonts/serif.woff2';
import handwriting from './engine/render/fonts/handwriting.woff2';
import marker from './engine/render/fonts/marker.woff2';
import curly from './engine/render/fonts/curly.woff2';
import pixel from './engine/render/fonts/pixel.woff2';
import scratch from './engine/render/fonts/scratch.woff2';

Object.assign(globalThis, {
    BW_RT: rt,
    BW_BWC: bwc,
    BW_MUSIC: music,
    BW_FONTS: {
        'Sans Serif': sansSerif, Serif: serif, Handwriting: handwriting, Marker: marker,
        Curly: curly, Pixel: pixel, Scratch: scratch,
    },
});
