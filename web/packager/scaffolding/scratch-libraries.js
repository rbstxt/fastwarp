// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
//
// Derived from TurboWarp/packager@33ff9ff. FastWarp changes are described in web/packager/UPSTREAM-CHANGES.md.

// If your package names don't match ours, just update them here and it will all just work

import VM from 'scratch-vm';
import Renderer from 'scratch-render';
import ScratchStorage from '@turbowarp/scratch-storage';
import AudioEngine from 'scratch-audio';
import {BitmapAdapter} from '@turbowarp/scratch-svg-renderer';
import renderFonts from '../../render-fonts.js';

const loadFonts = () => renderFonts.load();

export {
    VM,
    Renderer,
    ScratchStorage,
    AudioEngine,
    BitmapAdapter,
    loadFonts
};
