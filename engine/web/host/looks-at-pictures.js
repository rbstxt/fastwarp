// SPDX-License-Identifier: MPL-2.0
// Blocks that look at the pictures themselves, which must then all be ready before the start.
//
// Scans the serialized project bytes for the quoted opcodes directly. Decoding a multi-megabyte
// project to a string just to run a regular expression over it allocated a second copy of the
// whole project and needed tens of milliseconds on large projects.

const QUOTE = 0x22;
const NEEDLES = [
    'sensing_touchingobject',
    'sensing_touchingcolor',
    'sensing_coloristouchingcolor',
    'motion_ifonedgebounce',
].map(text => ({bytes: new TextEncoder().encode(text), first: text.charCodeAt(0)}));

const containsQuoted = (bytes, needle, first) => {
    const last = bytes.length - needle.length - 1;
    for (let at = bytes.indexOf(first, 1); at !== -1 && at <= last; at = bytes.indexOf(first, at + 1)) {
        if (bytes[at - 1] !== QUOTE || bytes[at + needle.length] !== QUOTE) continue;
        let i = 1;
        while (i < needle.length && bytes[at + i] === needle[i]) i++;
        if (i === needle.length) return true;
    }
    return false;
};

export const looksAtPictures = bytes => {
    if (bytes.length > 0x4000000) return true;
    for (const {bytes: needle, first} of NEEDLES) {
        if (containsQuoted(bytes, needle, first)) return true;
    }
    return false;
};
