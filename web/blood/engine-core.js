// SPDX-License-Identifier: GPL-3.0-only
// Engine modules shared by the editor and packaged projects. The caller decides how the
// binary engine assets are supplied: the editor imports ./files.js, while a packaged project
// embeds only what that project can use.
export {createRenderer} from '../../engine/web/render/index.js';
export {loadProjectData, looksAtPictures} from '../../engine/web/host/loader.js';
export {default as HostAudio} from '../../engine/web/host/audio.js';
export {default as Interpolator} from '../../engine/web/host/interpolate.js';
export {domKeyToScratch} from '../../engine/web/host/input.js';
export {engine as engineModules} from '../../engine/web/host/net.js';
