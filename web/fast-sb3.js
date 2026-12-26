// SPDX-License-Identifier: GPL-3.0-only
// Fast .sb3 loader using a zero-copy ZIP Central Directory parser, native Chromium
// DecompressionStream('deflate-raw') with filename deduplication, scratch-parser/sb3fix
// validation, and true MD5 asset caching.
// Falls back to vm.loadProject(data) for SB1/SB2/JSON/Zip64/non-standard inputs.

import pako from 'pako';
import validate from 'scratch-parser/lib/validate.js';
import sb3Validators from 'scratch-parser/lib/generated/sb3_validators.js';
import {
    guardProjectInput,
    guardSpriteJson,
    isSpriteJsonName,
} from './project-guard.js';
import {parseProjectJsonBytes, parseProjectJsonText, hasBackspaceControlEscapes, stripBackspaceControlChars} from './sb3-json.js';
import {hasUnsafeVariableIds, installLazyBlocks, installLazyLists, takeLazyBlocks, takeLazyLists} from './lazy-vm-blocks.js';
import {scanProjectJsonForLargeLists} from './sb3-list-scan.js';
import {perfMark, perfSpan} from './perf-marks.js';


// scratch-parser's validate() first tries the SB3 schema, then may repair the input in place
// through sb3fix and validate it again. Repaired projects must compile the repaired object, not
// the bytes in their container. Record each object's first schema result by wrapping the pinned
// generated validator once; validate() reads validators.project at call time.
const firstSb3SchemaResults = new WeakMap();
if (typeof sb3Validators.project === 'function' && !sb3Validators.project._rwRecordsFirstResult) {
    const inner = sb3Validators.project;
    const wrapped = function projectValidatorWithFirstResult(data, ...args) {
        const valid = inner.call(this, data, ...args);
        wrapped.errors = inner.errors;
        if (data && typeof data === 'object' && !firstSb3SchemaResults.has(data)) {
            firstSb3SchemaResults.set(data, Boolean(valid));
        }
        return valid;
    };
    wrapped._rwRecordsFirstResult = true;
    sb3Validators.project = wrapped;
}

// scratch-parser/lib/validate.js hasDuplicate/deepEqual, duplicated here because validate()
// treats duplicates as invalid but does not expose whether that was why sb3fix ran.
const validationDeepEqual = (a, b) => {
    if (a === b) return true;
    const isArrayA = Array.isArray(a);
    if (isArrayA !== Array.isArray(b)) return false;
    if (isArrayA) return a.length === b.length && a.every((item, i) => validationDeepEqual(item, b[i]));
    if (a instanceof Object && b instanceof Object) {
        const keys = Object.keys(a);
        return keys.length === Object.keys(b).length && keys.every(key => (
            Object.prototype.hasOwnProperty.call(b, key) && validationDeepEqual(a[key], b[key])
        ));
    }
    return false;
};

const hasDuplicateAssetItems = items => {
    if (!Array.isArray(items)) return false;
    const groups = Object.create(null);
    for (const item of items) {
        const key = `${item?.assetId}/${item?.name}`;
        const group = groups[key];
        if (!group) {
            groups[key] = [item];
        } else if (group.some(other => validationDeepEqual(item, other))) {
            return true;
        } else {
            group.push(item);
        }
    }
    return false;
};

const hasDuplicateAssets = input => (input?.targets || []).some(target => (
    hasDuplicateAssetItems(target?.costumes) || hasDuplicateAssetItems(target?.sounds)
));


// scratch-vm changes some otherwise-valid project data while it hydrates it. Original container
// bytes may be compiled only when none of those changes can affect what the engine sees. Edge
// projects keep the slower serialize path instead of approximating them.
function canCompileOriginalBytes(json) {
    if (hasUnsafeVariableIds(json)) return false;
    // Monitor coordinates are stored relative to a 480x360 stage. scratch-vm shifts them into
    // the configured stage while deserializing and shifts them back while serializing, so a
    // custom stage size is exact unless that shift clamps a monitor or floating-point addition
    // fails to round-trip.
    let monitorStageWidth = 480;
    let monitorStageHeight = 360;
    const stage = (json?.targets || []).find(target => target?.isStage);
    for (const comment of Object.values(stage?.comments || {})) {
        const magic = ' // _twconfig_';
        const line = String(comment?.text ?? '').split('\n').find(part => part.endsWith(magic));
        if (!line) continue;
        try {
            const options = JSON.parse(line.slice(0, -magic.length));
            monitorStageWidth = +options.width || monitorStageWidth;
            monitorStageHeight = +options.height || monitorStageHeight;
        } catch {
            return false;
        }
    }
    const monitorXOffset = (monitorStageWidth - 480) / 2;
    const monitorYOffset = (monitorStageHeight - 360) / 2;
    for (const monitor of json?.monitors || []) {
        if (typeof monitor?.x === 'number') {
            const shifted = monitor.x + monitorXOffset;
            if (shifted < 0 || shifted > monitorStageWidth || shifted - monitorXOffset !== monitor.x) return false;
        }
        if (typeof monitor?.y === 'number') {
            const shifted = monitor.y + monitorYOffset;
            if (shifted < 0 || shifted > monitorStageHeight || shifted - monitorYOffset !== monitor.y) return false;
        }
    }
    const spriteNames = new Set();
    for (const target of json?.targets || []) {
        if (!target || typeof target !== 'object') return false;
        if (!target.isStage) {
            if (spriteNames.has(target.name)) return false;
            spriteNames.add(target.name);
        }
        // installTargets() reduces layer orders before serialization. Raw values are equivalent
        // only when every target has one, because their relative order is then already explicit.
        if (typeof target.layerOrder !== 'number' || !Number.isFinite(target.layerOrder)) return false;
        // parseScratchObject wrap-clamps direction into [-179, 180]. Values inside the interval
        // are already exact; outside ones would change.
        if (typeof target.direction === 'number' && (target.direction < -179 || target.direction > 180)) return false;
        // The engine clamps currentCostume the same way in its target record, but target info
        // also uses the serialized value to choose the first costume to open.
        if (
            typeof target.currentCostume === 'number' &&
            (target.currentCostume < 0 || target.currentCostume >= (target.costumes || []).length)
        ) return false;
        for (const costume of target.costumes || []) {
            // loadCostume() derives missing rotation centers from the rendered asset. Bitmap
            // resolution is normalized to 2 as well, so only the standard already-normalized
            // form is byte-equivalent.
            if (typeof costume.rotationCenterX !== 'number' || typeof costume.rotationCenterY !== 'number') return false;
            if (costume.dataFormat !== 'svg' && costume.bitmapResolution !== 2) return false;
        }
        for (const sound of target.sounds || []) {
            // Deferred audio decoding uses the serialized rate/count verbatim. Missing or empty
            // metadata is replaced by a one-sample placeholder in scratch-vm.
            if (!Number.isInteger(sound.rate) || sound.rate <= 0) return false;
            if (!Number.isInteger(sound.sampleCount) || sound.sampleCount <= 0) return false;
        }
    }
    return true;
}

// Font deserialization silently drops malformed, duplicate, restricted or missing entries, and
// lowercases custom asset formats. Once assets have loaded, compare the surviving font manager
// state rather than guessing; only a project whose font list round-trips unchanged may compile
// its container bytes.
function customFontsRoundTrip(json, vm) {
    const input = json?.customFonts;
    if (!Array.isArray(input) || input.length === 0) return true;
    const manager = vm?.runtime?.fontManager;
    if (!manager) return false;
    const expected = [];
    const families = new Set();
    for (const font of input) {
        if (!font || typeof font !== 'object') return false;
        const {system, family, fallback, md5ext} = font;
        if (typeof system !== 'boolean' || typeof family !== 'string' || typeof fallback !== 'string') return false;
        const key = family.toLowerCase();
        if (families.has(key)) return false;
        families.add(key);
        if (system) {
            if (!manager.isValidSystemFont(family)) return false;
            expected.push(font);
        } else {
            if (!manager.isValidCustomFont(family) || typeof md5ext !== 'string') return false;
            expected.push(font);
        }
    }
    const installed = manager.fonts || [];
    if (installed.length !== expected.length) return false;
    return expected.every((font, index) => {
        const actual = installed[index];
        if (!actual || actual.system !== font.system || actual.family !== font.family || actual.fallback !== font.fallback) return false;
        if (font.system) return true;
        const dot = font.md5ext.indexOf('.');
        if (dot < 0) return false;
        const normalized = font.md5ext.slice(0, dot + 1) + font.md5ext.slice(dot + 1).toLowerCase();
        return actual.asset && `${actual.asset.assetId}.${actual.asset.dataFormat}` === normalized;
    });
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

const textDecoder = new TextDecoder('utf-8');

function findEocd(view, len) {
    const minPos = Math.max(0, len - 22 - 65535);
    for (let pos = len - 22; pos >= minPos; pos--) {
        if (view.getUint32(pos, true) === EOCD_SIG) {
            const commentLen = view.getUint16(pos + 20, true);
            if (pos + 22 + commentLen === len) return pos;
        }
    }
    return -1;
}

function parseZipEntries(bytes) {
    const len = bytes.byteLength;
    if (len < 22) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, len);
    const eocd = findEocd(view, len);
    if (eocd < 0) return null;

    const entryCount = view.getUint16(eocd + 10, true);
    const cdSize = view.getUint32(eocd + 12, true);
    const cdOffset = view.getUint32(eocd + 16, true);
    // Reject Zip64 or truncated central directory -> fall back to JSZip.
    if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return null;
    if (cdOffset + cdSize > len) return null;

    const entries = new Map();
    let pos = cdOffset;
    for (let i = 0; i < entryCount; i++) {
        if (pos + 46 > len || view.getUint32(pos, true) !== CD_SIG) return null;
        const method = view.getUint16(pos + 10, true);
        const compSize = view.getUint32(pos + 20, true);
        const uncompSize = view.getUint32(pos + 24, true);
        const nameLen = view.getUint16(pos + 28, true);
        const extraLen = view.getUint16(pos + 30, true);
        const commentLen = view.getUint16(pos + 32, true);
        const localOffset = view.getUint32(pos + 42, true);
        if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
            return null;
        }
        if (method !== 0 && method !== 8) return null;
        const nameStart = pos + 46;
        const name = textDecoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
        // Two entries with the same path are exactly the shadowing bug #37 relies on: `Map.set`
        // would keep the last one while scratch-vm's JSZip picks another. Refuse the archive rather
        // than silently pick a winner.
        if (entries.has(name)) return null;
        entries.set(name, {name, method, compSize, uncompSize, localOffset});
        pos = nameStart + nameLen + extraLen + commentLen;
    }
    return entries;
}

// Limit concurrent native DecompressionStream pipelines so Chromium spreads zlib
// work across worker threads without exhausting stream buffers on 1,000+ entries.
function createLimiter(maxConcurrent) {
    let active = 0;
    const queue = [];
    const next = () => {
        if (active >= maxConcurrent || queue.length === 0) return;
        active++;
        const {fn, resolve, reject} = queue.shift();
        Promise.resolve().then(fn).then(resolve, reject).finally(() => {
            active--;
            next();
        });
    };
    return fn => new Promise((resolve, reject) => {
        queue.push({fn, resolve, reject});
        next();
    });
}

async function inflateRawNative(compressed, expectedSize) {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    // Do not await write before reading; drain reader concurrently to avoid backpressure deadlock.
    // Attach a no-op rejection handler immediately so corrupt deflate streams never trigger
    // an unhandledrejection before we await writePromise below.
    const writePromise = writer.write(compressed).then(() => writer.close());
    writePromise.catch(() => {});
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    let readErr = null;
    try {
        for (;;) {
            const {done, value} = await reader.read();
            if (done) break;
            total += value.byteLength;
            chunks.push(value);
        }
    } catch (err) {
        readErr = err;
    } finally {
        try {
            await writePromise;
        } catch (writeErr) {
            if (!readErr) readErr = writeErr;
        }
    }
    if (readErr) throw readErr;
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(total || expectedSize);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return out;
}

function compressedEntryCopy(bytes, entry) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const off = entry.localOffset;
    if (off + 30 > bytes.byteLength || view.getUint32(off, true) !== LOCAL_SIG) return null;
    const nameLen = view.getUint16(off + 26, true);
    const extraLen = view.getUint16(off + 28, true);
    const dataStart = off + 30 + nameLen + extraLen;
    const dataEnd = dataStart + entry.compSize;
    if (dataEnd > bytes.byteLength) return null;
    return {
        method: entry.method,
        uncompressedSize: entry.uncompSize,
        // Compressed project JSON is tiny beside the archive and beside its inflated text. Keep
        // only this slice so deferred work can read the original bytes without pinning assets.
        data: bytes.slice(dataStart, dataEnd),
    };
}

async function readCompressedEntryCopy(copy) {
    if (!copy) return null;
    if (copy.method === 0) return copy.data;
    return inflateRawNative(copy.data, copy.uncompressedSize);
}

function readCompressedEntryCopySync(copy) {
    if (!copy) return null;
    if (copy.method === 0) return copy.data;
    const inflated = pako.inflateRaw(copy.data);
    return inflated.byteLength === copy.uncompressedSize ? inflated : null;
}

function createFastZip(bytes, entries) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const limit = createLimiter(24);
    const cache = new Map();
    const fileWrappers = new Map();

    const extractEntry = entry => {
        let promise = cache.get(entry.name);
        if (promise) return promise;
        promise = (async () => {
            const off = entry.localOffset;
            if (off + 30 > bytes.byteLength || view.getUint32(off, true) !== LOCAL_SIG) {
                throw new Error(`Invalid ZIP local header for ${entry.name}`);
            }
            const nameLen = view.getUint16(off + 26, true);
            const extraLen = view.getUint16(off + 28, true);
            const dataStart = off + 30 + nameLen + extraLen;
            const dataEnd = dataStart + entry.compSize;
            if (dataEnd > bytes.byteLength) {
                throw new Error(`Truncated ZIP entry ${entry.name}`);
            }
            const slice = bytes.subarray(dataStart, dataEnd);
            if (entry.method === 0) {
                return slice.slice();
            }
            return limit(() => inflateRawNative(slice, entry.uncompSize));
        })();
        cache.set(entry.name, promise);
        return promise;
    };

    const wrap = entry => {
        let wrapped = fileWrappers.get(entry.name);
        if (wrapped) return wrapped;
        wrapped = {
            name: entry.name,
            dir: entry.name.endsWith('/'),
            async(type) {
                return extractEntry(entry).then(u8 => {
                    switch (type) {
                    case 'uint8array':
                        return u8;
                    case 'string':
                    case 'text':
                        return textDecoder.decode(u8);
                    case 'arraybuffer':
                        return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
                    default:
                        throw new Error(`Unsupported FastZip output type: ${type}`);
                    }
                });
            },
        };
        fileWrappers.set(entry.name, wrapped);
        return wrapped;
    };

    const files = Object.create(null);
    for (const entry of entries.values()) {
        files[entry.name] = wrap(entry);
    }

    return {
        files,
        releaseEntries() {
            cache.clear();
        },
        file(query) {
            if (query instanceof RegExp) {
                const matched = [];
                for (const entry of entries.values()) {
                    if (query.test(entry.name)) matched.push(wrap(entry));
                }
                return matched;
            }
            const entry = entries.get(query);
            return entry ? wrap(entry) : null;
        },
    };
}

/**
 * Validate a `.sprite3`/`.sprite2` upload before `vm.addSprite` ever sees it.
 *
 * `vm.addSprite` runs scratch-parser's `unzip.js` and then `sb3.deserialize` with no project
 * guard, so a cyclic script or a duplicate `sprite.json` entry could enter through a sprite
 * (bugs #50). This parses the archive with the same central-directory reader as the fast `.sb3`
 * path, applies the duplicate-entry check, and validates `sprite.json`'s block graph.
 *
 * @param {ArrayBuffer|Uint8Array} data Raw `.sprite3` bytes.
 * @param {{validateBlocks?: boolean}} [options] Block-graph walk (editor) or not (player).
 * @throws {ProjectRejected}
 */
export async function guardSpriteArchive(data, options = {}) {
    const validateBlocks = options.validateBlocks ?? true;
    let bytes;
    if (data instanceof ArrayBuffer) {
        bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
        bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
        return;
    }
    guardProjectInput(bytes);
    if (typeof DecompressionStream !== 'function') return;
    if (bytes.byteLength < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return;
    const entries = parseZipEntries(bytes);
    if (!entries) return;

    let spriteEntry = entries.get('sprite.json');
    if (!spriteEntry) {
        for (const entry of entries.values()) {
            if (isSpriteJsonName(entry.name) || /^([^/]*\/)?sprite\.json$/.test(entry.name)) {
                spriteEntry = entry;
                break;
            }
        }
    }
    if (!spriteEntry) return;

    const fastZip = createFastZip(bytes, entries);
    let spriteJson;
    try {
        const text = await fastZip.file(spriteEntry.name).async('string');
        spriteJson = JSON.parse(stripBackspaceControlChars(text));
    } catch {
        return;
    }
    guardSpriteJson(spriteJson, {validateBlocks});
}

/**
 * Best-effort extraction of `project.json` from raw `.sb3`/JSON input without modifying the VM.
 * Used to pre-check untrusted custom `extensionURLs` before `vm.quit()` / `vm.clear()`.
 *
 * Returns `null` for input that cannot be inspected.
 */
export async function extractProjectJson(data) {
    if (typeof data === 'string') {
        try {
            return parseProjectJsonText(data);
        } catch {
            return null;
        }
    }
    if (data && typeof data === 'object' && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) {
        return data;
    }
    if (typeof DecompressionStream !== 'function') return null;
    let bytes;
    if (data instanceof ArrayBuffer) {
        bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
        bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
        return null;
    }
    if (bytes.byteLength < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return null;
    const entries = parseZipEntries(bytes);
    if (!entries) return null;
    let projectEntry = entries.get('project.json');
    if (!projectEntry) {
        for (const entry of entries.values()) {
            if (/^([^/]*\/)?project\.json$/.test(entry.name)) {
                projectEntry = entry;
                break;
            }
        }
    }
    if (!projectEntry) return null;
    const extractStart = perfMark('extract-json-start');
    try {
        const fastZip = createFastZip(bytes, entries);
        const text = await fastZip.file(projectEntry.name).async('string');
        const parsed = parseProjectJsonText(text);
        perfSpan('extract-json', extractStart);
        return parsed;
    } catch {
        return null;
    }
}

function zipEntriesFromGuard(entries) {
    if (!Array.isArray(entries)) return null;
    const map = new Map();
    for (const entry of entries) {
        if (entry.method !== 0 && entry.method !== 8) return null;
        if (typeof entry.localOffset !== 'number') return null;
        map.set(entry.name, entry);
    }
    return map;
}

function findProjectEntry(entries) {
    const root = entries.get('project.json');
    if (root) return root;
    for (const entry of entries.values()) {
        if (/^([^/]*\/)?project\.json$/.test(entry.name)) return entry;
    }
    return null;
}

// Parse project.json without materializing very large list contents. The scanner validates the
// complete JSON byte stream first; only a visible list monitor forces the ordinary full parse,
// because those values are part of the initial scratch-vm state.
function copyBytesWithoutRanges(bytes, ranges) {
    const sorted = [...ranges].sort((a, b) => a.start - b.start);
    let outLength = bytes.length;
    for (const item of sorted) outLength -= item.end - item.start;
    const out = new Uint8Array(outLength);
    let from = 0;
    let to = 0;
    for (const item of sorted) {
        out.set(bytes.subarray(from, item.start), to);
        to += item.start - from;
        from = item.end;
    }
    out.set(bytes.subarray(from), to);
    return out;
}

function parseProjectJsonSkippingLargeLists(projectBytes) {
    const full = () => ({json: parseProjectJsonBytes(projectBytes), strippedLists: null});
    // Below a few MiB the extra whole-file scan can cost more time than the list values cost
    // to parse. Large-list projects cross this size long before their contents matter to memory.
    if (projectBytes.byteLength < 4 * 1024 * 1024) return full();
    if (hasBackspaceControlEscapes(projectBytes)) return full();
    const scanned = scanProjectJsonForLargeLists(projectBytes);
    if (!scanned || scanned.stripped.length === 0) return full();
    const json = parseProjectJsonBytes(scanned.bytes);
    const visible = new Set();
    for (const monitor of json?.monitors || []) {
        if (monitor?.opcode === 'data_listcontents' && monitor.visible) visible.add(monitor.id);
    }
    const hidden = scanned.stripped.filter(item => !visible.has(item.id));
    if (hidden.length === 0) return full();
    if (hidden.length !== scanned.stripped.length) {
        // A visible monitor needs its initial rows, but visibility must not force every hidden
        // multimillion-row list in the same project back into scratch-vm's initial object.
        const partialBytes = copyBytesWithoutRanges(projectBytes, hidden);
        return {json: parseProjectJsonBytes(partialBytes), strippedLists: hidden};
    }
    return {json, strippedLists: scanned.stripped};
}

function restoreFullProjectJson(prepared) {
    if (!prepared?.strippedLists) return;
    prepared.json = parseProjectJsonBytes(prepared.jsonBytes);
    prepared.strippedLists = null;
}

/**
 * Read a project's container once, before any block walk or VM work: check the archive entries
 * and inflate and parse `project.json` at most once. The returned `fastZip` is the same archive
 * wrapper `tryFastLoadProject` hands to `vm.deserializeProject`, so the central directory is not
 * scanned and `project.json` is not inflated or parsed a second and third time.
 *
 * `preloadedJson` is the JSON `web/early-preload.js` already parsed from these exact bytes (the
 * preloader only attaches it to the buffer it handed out), which removes the second JSON.parse of
 * a project page.
 *
 * @param {ArrayBuffer|Uint8Array|string|object} data Raw project input.
 * @param {object|null} [preloadedJson] JSON the preloader parsed from `data`.
 * @returns {Promise<{kind: string, json: object|null, fastZip: object|null, prechecked: boolean}>}
 * @throws {ProjectRejected} for duplicated archive entries (see project-guard.js).
 */
export async function inspectProjectInput(data, preloadedJson = null) {
    const guard = guardProjectInput(data);
    const prepared = {kind: guard.kind, json: null, fastZip: null, prechecked: false};
    if (guard.kind === 'json') {
        try {
            prepared.json = parseProjectJsonText(data);
        } catch {
            // Invalid JSON is reported by vm.loadProject's own parser.
        }
    } else if (guard.kind === 'object') {
        prepared.json = data;
    } else if (guard.kind === 'zip') {
        if (typeof DecompressionStream !== 'function') return prepared;
        const entries = zipEntriesFromGuard(guard.entries);
        if (!entries) return prepared;
        const bytes = data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const projectEntry = findProjectEntry(entries);
        if (!projectEntry) return prepared;
        perfMark('sb3-scan-end');
        const fastZip = createFastZip(bytes, entries);
        const parseStart = perfMark('sb3-parse-start');
        try {
            const projectBytes = await fastZip.file(projectEntry.name).async('uint8array');
            prepared.jsonBytes = projectBytes;
            const parsedProject = parseProjectJsonSkippingLargeLists(projectBytes);
            prepared.json = parsedProject.json;
            prepared.strippedLists = parsedProject.strippedLists;
            prepared.fastZip = fastZip;
            const compressedProject = compressedEntryCopy(bytes, projectEntry);
            prepared.readOriginalBytes = compressedProject ? async () => readCompressedEntryCopy(compressedProject) : null;
            prepared.readOriginalBytesSync = compressedProject ? () => readCompressedEntryCopySync(compressedProject) : null;
        } catch {
            return prepared;
        }
        perfSpan('sb3-parse', parseStart);
        perfMark('sb3-parse-end');
    } else if (guard.kind === 'bare') {
        // Serialized project.json bytes (project pages serve JSON directly). SB1/SB2 binaries
        // start with their own signature and stay on vm.loadProject.
        if (preloadedJson && typeof preloadedJson === 'object' && !Array.isArray(preloadedJson)) {
            prepared.json = preloadedJson;
            const exactBytes = data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            prepared.jsonBytes = exactBytes.byteOffset === 0 && exactBytes.byteLength === exactBytes.buffer.byteLength
                ? exactBytes : exactBytes.slice();
            const originalBytes = prepared.jsonBytes;
            prepared.readOriginalBytes = async () => originalBytes;
            prepared.readOriginalBytesSync = () => originalBytes;
            prepared.readCompileBytes = async () => originalBytes;
            perfMark('sb3-parse-end');
        } else {
            const bytes = data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            let i = 0;
            while (i < bytes.byteLength && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a ||
                bytes[i] === 0x0d || bytes[i] === 0xef || bytes[i] === 0xbb || bytes[i] === 0xbf)) i++;
            if (bytes[i] !== 0x7b) return prepared;
            const parseStart = perfMark('sb3-parse-start');
            try {
                prepared.jsonBytes = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
                    ? bytes : bytes.slice();
                const originalBytes = prepared.jsonBytes;
                prepared.readOriginalBytes = async () => originalBytes;
                prepared.readOriginalBytesSync = () => originalBytes;
                prepared.readCompileBytes = async () => originalBytes;
                prepared.json = parseProjectJsonBytes(prepared.jsonBytes);
            } catch {
                return prepared;
            }
            perfSpan('sb3-parse', parseStart);
            perfMark('sb3-parse-end');
        }
    }
    if (!prepared.json || typeof prepared.json !== 'object' || Array.isArray(prepared.json)) {
        prepared.json = null;
        prepared.fastZip = null;
        prepared.jsonBytes = null;
        prepared.readOriginalBytes = null;
        prepared.readOriginalBytesSync = null;
        prepared.readCompileBytes = null;
        prepared.strippedLists = null;
    }
    return prepared;
}

/**
 * Fast-path loader for a project `inspectProjectInput` already read.
 *
 * Returns `'loaded'` if loaded via the fast path, `'aborted'` if cancelled by `precheck`, and
 * `'fallback'` if the caller should fall back to `vm.loadProject(data)`.
 */
export async function tryFastLoadProject(vm, prepared, precheck = null, {lazyBlocks = false} = {}) {
    if (!prepared?.json || !Array.isArray(prepared.json.targets)) return 'fallback';

    // A stripped list scan is only valid input for a player that can restore those values from
    // the original bytes. Editor loads and inputs without a byte source need the ordinary object.
    if (prepared.strippedLists && (!lazyBlocks || typeof prepared.readOriginalBytes !== 'function')) {
        restoreFullProjectJson(prepared);
    }

    // Duplicates make validate() run the in-place repairer even when the schema itself passes.
    // Remember them before repair so original bytes are compiled only for truly untouched input.
    const duplicatesBeforeValidation = hasDuplicateAssets(prepared.json);

    // Validate (and automatically repair via @turbowarp/sb3fix when possible). A scanned object
    // that would need repair is first reparsed in full: repairing stripped JSON would otherwise
    // discard list values that schema validation never needed to inspect.
    let validated = null;
    const validateStart = perfMark('sb3-validate-start');
    if (prepared.strippedLists) {
        let schemaValid = false;
        try {
            schemaValid = sb3Validators.project(prepared.json);
        } catch {
            schemaValid = false;
        }
        if (schemaValid && !hasDuplicateAssets(prepared.json)) {
            prepared.json.projectVersion = 3;
            validated = prepared.json;
        } else {
            restoreFullProjectJson(prepared);
        }
    }
    if (!validated) {
        try {
            validated = await new Promise((resolve, reject) => {
                validate(false, prepared.json, (err, res) => (err ? reject(err) : resolve(res)));
            });
        } catch {
            return 'fallback';
        }
    }
    perfSpan('sb3-validate', validateStart);
    perfMark('sb3-validate-end');
    if (!validated || validated.projectVersion !== 3) return 'fallback';

    // The installer's pre-check already ran on this exact object; a repaired copy needs it again.
    if (typeof precheck === 'function' && !(prepared.prechecked && validated === prepared.json)) {
        const precheckStart = perfMark('sb3-precheck-start');
        const ok = await precheck(validated);
        perfSpan('sb3-precheck', precheckStart);
        if (!ok) return 'aborted';
    }

    // During fast deserialization, reuse exact Asset instances for duplicate costumes by computing
    // true content MD5 (memoized per Uint8Array) rather than trusting ZIP filenames.
    const storage = vm.runtime.storage;
    const origCreateAsset = storage?.createAsset;
    const assetCache = new Map();
    const md5ByBuffer = new WeakMap();
    if (storage && origCreateAsset && typeof storage.md5 === 'function') {
        storage.createAsset = function fastCreateAsset(assetType, dataFormat, assetData, assetId, generateId) {
            if (generateId && !assetId && assetData instanceof Uint8Array) {
                let realMd5 = md5ByBuffer.get(assetData);
                if (!realMd5) {
                    realMd5 = storage.md5(assetData);
                    md5ByBuffer.set(assetData, realMd5);
                }
                const key = `${assetType?.name ?? ''}:${dataFormat}:${realMd5}`;
                let cached = assetCache.get(key);
                if (!cached) {
                    cached = origCreateAsset.call(this, assetType, dataFormat, assetData, realMd5, false);
                    assetCache.set(key, cached);
                }
                return cached;
            }
            return origCreateAsset.call(this, assetType, dataFormat, assetData, assetId, generateId);
        };
    }

    // When the first schema pass accepted the parsed object and no duplicate-asset repair
    // could have run, validation's only mutation is the ignored top-level projectVersion.
    // The bytes read from the container then exactly describe the installed project. The
    // engine can compile those bytes later instead of serializing scratch-vm's hydrated
    // blocks back to JSON. Backspace escapes are not equivalent: scratch-parser strips
    // those control characters before JSON.parse, so such projects keep the serialize path.
    const originalBytesExact = validated === prepared.json &&
        prepared.jsonBytes &&
        typeof prepared.readOriginalBytes === 'function' &&
        firstSb3SchemaResults.get(prepared.json) === true &&
        !duplicatesBeforeValidation &&
        !hasBackspaceControlEscapes(prepared.jsonBytes);
    if (originalBytesExact && canCompileOriginalBytes(validated)) {
        prepared.compileOriginalBytes = true;
    }

    const lazyBlockData = lazyBlocks ? takeLazyBlocks(validated) : null;
    // Deferred list contents are read back from the container bytes. Unlike lazy blocks, whose
    // serialized objects are still held for synchronous reconstruction, this path therefore
    // requires exact original bytes.
    const lazyListData = lazyBlocks && originalBytesExact ? takeLazyLists(validated, prepared.strippedLists) : null;

    // project.json itself is not read again during deserialization. Drop the inflated text before
    // asset loading so a large list project is not held in memory simply because installation is
    // still in progress; exact compilation and hydration reread the small compressed entry.
    prepared.jsonBytes = null;
    prepared.fastZip?.releaseEntries?.();

    try {
        const deserializeStart = perfMark('sb3-deserialize-start');
        await vm.deserializeProject(validated, prepared.fastZip);
        if (prepared.compileOriginalBytes && !customFontsRoundTrip(validated, vm)) {
            prepared.compileOriginalBytes = false;
        }
        const lazyInstallFailed = () => {
            if (lazyBlockData) {
                validated.targets.forEach((target, index) => {
                    if (target && typeof target === 'object') target.blocks = lazyBlockData[index] || {};
                });
                for (const target of vm.runtime.targets) delete target._rwLazyBlocks;
                delete vm._rwLazyBlockExtensions;
            }
            return 'fallback';
        };
        if (lazyBlockData && !installLazyBlocks(vm, lazyBlockData, validated.extensionURLs, validated.targets)) {
            return lazyInstallFailed();
        }
        if (lazyListData && !installLazyLists(
            vm, lazyListData, prepared.readOriginalBytes, prepared.readOriginalBytesSync, validated.targets
        )) {
            return lazyInstallFailed();
        }
        perfSpan('sb3-deserialize', deserializeStart);
        vm.runtime.handleProjectLoaded();
        perfMark('sb3-deserialize-end');
        return 'loaded';
    } finally {
        if (storage && origCreateAsset) {
            storage.createAsset = origCreateAsset;
        }
    }
}

/**
 * Fast-path loader for binary .sb3 archives (kept for callers that have only the raw bytes).
 *
 * Returns `'loaded'` if loaded via the fast path, `'aborted'` if cancelled by `precheck`, and
 * `'fallback'` if the caller should fall back to `vm.loadProject(data)`.
 */
export async function tryFastLoadSb3(vm, data, precheck = null) {
    let prepared;
    try {
        prepared = await inspectProjectInput(data);
    } catch {
        return 'fallback';
    }
    if (prepared.kind !== 'zip' || !prepared.json) return 'fallback';
    return tryFastLoadProject(vm, prepared, precheck);
}
