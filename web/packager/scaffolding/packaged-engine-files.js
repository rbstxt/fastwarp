// SPDX-License-Identifier: GPL-3.0-only
// The runtime is always needed. The compiler, instrument samples and fonts are supplied by the
// individual exported project when analysis proves that it can use them.
import {inflate} from 'pako';
import rt from '../../../engine/dist/rt.wasm';

Object.assign(globalThis, {
    BW_RT: rt,
    FASTWARP_INFLATE: inflate,
    // Packaged projects are self-contained. If project analysis says a sample or font is
    // unreachable, the offline export must fail closed rather than falling back to a URL.
    BW_FONTS: {},
    BW_MUSIC: {load() { throw new Error('instrument samples are not used by this project'); }},
});
