// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this file,
// You can obtain one at https://mozilla.org/MPL/2.0/.
// SPDX-License-Identifier: GPL-3.0-only

// Reads the initial variable and list values out of a precompiled project's static image.
// The packager blanks them in the exported project.json because the image already carries
// them; scratch-vm gets them back here, both for custom scripts that read them and for the
// fallback that runs the project when the engine cannot.

const TAG_MASK = 0xffff000000000000n;
const BOOL_TAG = 0xfff9000000000000n;
const STRING_TAG = 0xfffa000000000000n;
const PAYLOAD_MASK = 0x0000ffffffffffffn;

const conv = new ArrayBuffer(8);
const convF64 = new Float64Array(conv);
const convU64 = new BigUint64Array(conv);
const bitsToNumber = bits => {
    convU64[0] = BigInt.asUintN(64, bits);
    return convF64[0];
};

export const readPrecompiledValues = precompiled => {
    const image = precompiled && precompiled.image;
    if (!image || typeof image.byteLength !== 'number' || !image.byteLength) {
        throw new Error('compiled project image is missing or empty');
    }
    const info = typeof precompiled.info === 'string' ? JSON.parse(precompiled.info) : precompiled.info;
    if (!info || !Array.isArray(info.targets) || !info.targets.length) throw new Error('compiled project info has no targets');
    const base = precompiled.base >>> 0;
    const view = new DataView(image.buffer, image.byteOffset, image.byteLength);

    const readString = ptr => {
        const at = (ptr - base) >>> 0;
        const length = view.getUint32(at, true);
        const flags = view.getUint32(at + 4, true);
        const start = flags & 0x100 ? (view.getUint32(at + 16, true) - base) >>> 0 : at + 16;
        let result = '';
        for (let i = 0; i < length; i += 4096) {
            const count = Math.min(4096, length - i);
            const units = new Array(count);
            for (let j = 0; j < count; j++) units[j] = view.getUint16(start + (i + j) * 2, true);
            result += String.fromCharCode.apply(null, units);
        }
        return result;
    };
    const decodeBits = bits => {
        bits = BigInt.asUintN(64, bits);
        const tag = bits & TAG_MASK;
        if (tag === STRING_TAG) return readString(Number(bits & PAYLOAD_MASK) >>> 0);
        if (tag === BOOL_TAG) return (bits & 1n) !== 0n;
        return bitsToNumber(bits);
    };
    const readBits = at => decodeBits(view.getBigUint64(at, true));

    return (info.targets || []).map(target => {
        const variables = {}, lists = {};
        for (const variable of target.variables || []) {
            variables[variable.id] = readBits((variable.addr >>> 0) - base);
        }
        for (const list of target.lists || []) {
            const at = (list.addr >>> 0) - base;
            const data = (view.getUint32(at, true) - base) >>> 0;
            const length = view.getUint32(at + 4, true);
            const items = new Array(length);
            // Lists of zeros are left out of the image and live in the zeroed tail.
            if (data >= image.length) items.fill(0);
            else for (let i = 0; i < length; i++) items[i] = readBits(data + i * 8);
            lists[list.id] = items;
        }
        return {name: target.name, isStage: !!target.isStage, variables, lists};
    });
};
