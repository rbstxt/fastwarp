// SPDX-License-Identifier: GPL-3.0-only
// Fast .sb3 loader using a zero-copy ZIP Central Directory parser, native Chromium
// DecompressionStream('deflate-raw') with filename deduplication, scratch-parser/sb3fix
// validation, and true MD5 asset caching.
// Falls back to vm.loadProject(data) for SB1/SB2/JSON/Zip64/non-standard inputs.

import validate from 'scratch-parser/lib/validate.js';
import {
    guardProjectInput,
    guardSpriteJson,
    isSpriteJsonName,
} from './project-guard.js';
import {parseProjectJsonBytes, parseProjectJsonText} from './sb3-json.js';
import {perfMark, perfSpan} from './perf-marks.js';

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
            const text = await fastZip.file(projectEntry.name).async('string');
            prepared.json = parseProjectJsonText(text);
            prepared.fastZip = fastZip;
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
                prepared.json = parseProjectJsonBytes(bytes);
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
    }
    return prepared;
}

/**
 * Fast-path loader for a project `inspectProjectInput` already read.
 *
 * Returns `'loaded'` if loaded via the fast path, `'aborted'` if cancelled by `precheck`, and
 * `'fallback'` if the caller should fall back to `vm.loadProject(data)`.
 */
export async function tryFastLoadProject(vm, prepared, precheck = null) {
    if (!prepared?.json || !Array.isArray(prepared.json.targets)) return 'fallback';

    // Validate (and automatically repair via @turbowarp/sb3fix when possible).
    let validated;
    const validateStart = perfMark('sb3-validate-start');
    try {
        validated = await new Promise((resolve, reject) => {
            validate(false, prepared.json, (err, res) => (err ? reject(err) : resolve(res)));
        });
    } catch {
        return 'fallback';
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

    try {
        const deserializeStart = perfMark('sb3-deserialize-start');
        await vm.deserializeProject(validated, prepared.fastZip);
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
