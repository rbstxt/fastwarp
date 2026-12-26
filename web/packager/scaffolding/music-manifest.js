// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
// SPDX-License-Identifier: GPL-3.0-only

// scratch-vm's music manifest normally embeds sixty-one copies of the same mp3 bytes that
// engine/web/host/music.pack stores contiguously. Exported projects embed only the pack; this
// module hands scratch-vm blob URLs for byte ranges of that one copy, so the scratch-vm fallback
// keeps every instrument without duplicating the sample data.
/* global BW_MUSIC */

const DRUMS = [
    '1-snare', '2-bass-drum', '3-side-stick', '4-crash-cymbal', '5-open-hi-hat', '6-closed-hi-hat',
    '7-tambourine', '8-hand-clap', '9-claves', '10-wood-block', '11-cowbell', '12-triangle',
    '13-bongo', '14-conga', '15-cabasa', '16-guiro', '17-vibraslap', '18-cuica',
];
const INSTRUMENTS = [
    '1-piano', '2-electric-piano', '3-organ', '4-guitar', '5-electric-guitar', '6-bass',
    '7-pizzicato', '8-cello', '9-trombone', '10-clarinet', '11-saxophone', '12-flute',
    '13-wooden-flute', '14-bassoon', '15-choir', '16-vibraphone', '17-music-box', '18-steel-drum',
    '19-marimba', '20-synth-lead', '21-synth-pad',
];

const fail = () => {
    throw new Error('instrument samples are not used by this project');
};

const makeManifest = () => {
    if (typeof BW_MUSIC !== 'object' || !BW_MUSIC || typeof BW_MUSIC.bytes !== 'function') return null;
    const bytes = BW_MUSIC.bytes();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const infoLength = view.getUint32(0, true);
    const start = 4 + infoLength;
    const info = JSON.parse(new TextDecoder().decode(bytes.subarray(4, start)));
    const blob = new Blob([bytes], {type: 'application/octet-stream'});
    const url = ([at, length]) => URL.createObjectURL(blob.slice(start + at, start + at + length, 'audio/mpeg'));
    const manifest = {};
    info.drums.forEach((place, index) => {
        manifest[`drums/${DRUMS[index]}.mp3`] = url(place);
    });
    info.instruments.forEach((instrument, instrumentIndex) => {
        instrument.files.forEach((place, noteIndex) => {
            const note = instrument.notes[noteIndex];
            manifest[`instruments/${INSTRUMENTS[instrumentIndex]}/${note}.mp3`] = url(place);
        });
    });
    return manifest;
};

let manifest = null;
const ensureManifest = () => {
    if (manifest) return manifest;
    try {
        const made = makeManifest();
        if (made) manifest = made;
    } catch (_) {
        manifest = {};
    }
    return manifest || {};
};

// Webpack evaluates this module with the rest of scratch-vm before the individual export's
// BW_MUSIC assignment runs. The sounds themselves are needed only when a music block asks for
// one, so every lookup builds the byte-range URLs lazily and in the right order.
module.exports = new Proxy({}, {
    get: (target, property) => ensureManifest()[property],
    has: (target, property) => property in ensureManifest(),
    ownKeys: () => Reflect.ownKeys(ensureManifest()),
    getOwnPropertyDescriptor: (target, property) => Object.getOwnPropertyDescriptor(ensureManifest(), property),
});
